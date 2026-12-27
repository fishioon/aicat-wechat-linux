import { createDecipheriv, createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import type { SendUIItem } from "./wx-send";

const maxImage = 10 * 1024 * 1024;
const png = Buffer.from("89504e470d0a1a0a", "hex");
const V2_MAGIC = Buffer.from([0x07, 0x08, 0x56, 0x32, 0x08, 0x07]);
const V2_HEADER_SIZE = 15;
type Format = NonNullable<ReturnType<typeof imageFormat>>;
type ImageKeyMaterial = { aes: Buffer; xor: number };

const imageKeyCache = new Map<string, ImageKeyMaterial>();

function imageFormat(data: Buffer) {
  if (data.length < 24) return;
  if (data.subarray(0, 8).equals(png) && data.toString("latin1", 12, 16) === "IHDR") return "png";
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "jpeg";
  if (/^GIF8[79]a$/.test(data.toString("latin1", 0, 6))) return "gif";
  if (data.toString("latin1", 0, 2) === "BM") return "bmp";
  if (data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") return "webp";
}

async function decodeImage(data: Buffer, format: Format, output?: string) {
  if (format === "png" && !data.includes(Buffer.from("0000000049454e44ae426082", "hex"))) return false;
  if (format === "jpeg" && !data.includes(Buffer.from([0xff, 0xd9]))) return false;
  if (format === "gif" && data.at(-1) !== 0x3b) return false;
  if (format === "webp" && data.readUInt32LE(4) + 8 > data.length) return false;
  if (format === "bmp" && data.readUInt32LE(2) > data.length) return false;
  const input = format === "gif" ? "gif" : format + "_pipe";
  return runDecoder(data, input, output
    ? ["-threads", "1", "-c:v", "png", "-f", "image2", output]
    : ["-f", "null", "-"]);
}

async function runDecoder(data: Buffer, input: string, output: string[]) {
  const proc = Bun.spawn([
    "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-abort_on", "empty_output",
    "-protocol_whitelist", "pipe", "-f", input, "-threads", "1",
    "-max_pixels", "40000000", "-i", "pipe:0", "-frames:v", "1", ...output,
  ], { stdin: data, stdout: "ignore", stderr: "ignore" });
  const timer = setTimeout(() => proc.kill("SIGKILL"), 10000);
  try {
    return (await proc.exited) === 0;
  } finally {
    clearTimeout(timer);
  }
}

function wxgfFrame(data: Buffer) {
  const vps = Buffer.from([0, 0, 1, 0x40, 1]);
  let largest: Buffer | undefined;
  for (let i = data.indexOf(vps, 8); i >= 0; i = data.indexOf(vps, i + vps.length)) {
    for (const start of data[i - 1] === 0 ? [i - 1, i] : [i]) {
      if (start < 8) continue;
      const size = data.readUInt32BE(start - 4);
      if (size < 24 || start + size > data.length || size <= (largest?.length ?? 0)) continue;
      largest = data.subarray(start, start + size);
    }
  }
  return largest;
}

async function convertWXGF(data: Buffer) {
  const frame = wxgfFrame(data);
  if (!frame) {
    console.warn("[media] WXGF_FRAME_NOT_FOUND");
    return;
  }
  const dir = await fs.promises.mkdtemp(path.join(tmpdir(), "aicat-image-"));
  try {
    const output = path.join(dir, "image.jpg");
    const converted = await runDecoder(frame, "hevc", [
      "-threads", "1", "-c:v", "mjpeg", "-q:v", "2", "-pix_fmt", "yuvj444p",
      "-fs", String(maxImage), "-f", "image2", output,
    ]);
    if (!converted) {
      console.warn("[media] WXGF_DECODE_FAILED");
      return;
    }
    if ((await fs.promises.stat(output)).size > maxImage) return "large";
    const jpeg = await fs.promises.readFile(output);
    if (imageFormat(jpeg) === "jpeg" && jpeg.at(-2) === 0xff && jpeg.at(-1) === 0xd9) return jpeg;
    console.warn("[media] WXGF_INCOMPLETE_OUTPUT");
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

function animatedPNG(data: Buffer) {
  for (let i = 8; i + 12 <= data.length; i += data.readUInt32BE(i) + 12) {
    const chunk = data.toString("latin1", i + 4, i + 8);
    if (chunk === "acTL") return true;
    if (chunk === "IDAT") break;
  }
  return false;
}

export async function outgoingAttachment(target: string, attachment: File): Promise<SendUIItem> {
  const file: SendUIItem = { kind: "file", containerPath: target };
  const head = Buffer.from(await attachment.slice(0, 24).arrayBuffer());
  const format = imageFormat(head);
  if (!format || format === "gif") return file;
  if (format === "webp" && head.toString("latin1", 12, 16) === "VP8X" && (head[20] & 2)) return file;
  const data = Buffer.from(await attachment.arrayBuffer());
  if (format === "png" && animatedPNG(data)) return file;

  const convert = format === "bmp" || format === "webp";
  const output = convert ? path.join(path.dirname(target), "converted-" + crypto.randomUUID() + ".png") : undefined;
  if (!(await decodeImage(data, format, output))) return file;
  return { kind: "image", containerPath: output ?? target, contentType: output ? "image/png" : "image/" + format };
}

export function mediaScope(account: string, roomid: string) {
  return createHash("sha256").update(account).update("\0").update(roomid).digest("hex");
}

export function imageID(account: string, roomid: string, localID: bigint, time: bigint, md5: string) {
  return [mediaScope(account, roomid), localID, time, /^[a-f0-9]{32}$/.test(md5) ? md5 : ""].join(".");
}

export function resourceMD5(data?: Buffer | null) {
  if (!data) return "";
  const marker = Buffer.from([0x12, 0x22, 0x0a, 0x20]);
  const index = data.indexOf(marker);
  const value = index < 0 ? data : data.subarray(index + marker.length, index + marker.length + 32);
  return value.toString("latin1").match(/[a-f0-9]{32}/i)?.[0].toLowerCase() ?? "";
}

function* candidates(root: string, hashes: string[], includePreview: boolean) {
  if (!hashes.length || !fs.existsSync(root) || fs.realpathSync(root) !== root) return;
  const months = fs.readdirSync(root).filter((name) => /^\d{4}-\d{2}$/.test(name)).sort().reverse();
  for (const suffix of includePreview ? ["_h", "", "_t"] : ["_h", ""]) {
    for (const hash of hashes) {
      for (const month of months) {
        const base = path.join(root, month, "Img", hash + suffix);
        for (const ext of ["dat", "jpg", "jpeg", "png", "webp", "gif", "bmp"]) {
          yield { file: base + "." + ext, preview: suffix === "_t" };
        }
      }
    }
  }
}

function listV2Files(attachRoot: string): string[] {
  const items: { file: string; mtimeMs: number }[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith(".dat")) {
        let fd: number | undefined;
        try {
          fd = fs.openSync(full, "r");
          const hdr = Buffer.allocUnsafe(V2_MAGIC.length);
          if (fs.readSync(fd, hdr, 0, V2_MAGIC.length, 0) === V2_MAGIC.length && hdr.equals(V2_MAGIC)) {
            items.push({ file: full, mtimeMs: fs.statSync(full).mtimeMs });
          }
        } catch {
        } finally {
          if (fd !== undefined) fs.closeSync(fd);
        }
      }
    }
  };
  if (fs.existsSync(attachRoot)) walk(attachRoot);
  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return items.map((i) => i.file);
}

function isImageHeader(data: Buffer): boolean {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return true;
  if (data.length >= 8 && data.subarray(0, 8).equals(png)) return true;
  if (data.length >= 6 && /^GIF8[79]a$/.test(data.toString("latin1", 0, 6))) return true;
  if (data.length >= 12 && data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") return true;
  if (data.length >= 4 && data.subarray(0, 4).toString("ascii") === "wxgf") return true;
  return false;
}

function deriveImageKey(accountDir: string, attachRoot: string): ImageKeyMaterial {
  const cached = imageKeyCache.get(accountDir);
  if (cached) return cached;

  const files = listV2Files(attachRoot);
  if (files.length === 0) throw Error("NO_V2_IMAGE_SAMPLES");

  const xorCounts = new Map<number, number>();
  const templates: Buffer[] = [];
  const seenBlocks = new Set<string>();

  for (const file of files) {
    if (!file.endsWith("_t.dat")) continue;
    try {
      const data = fs.readFileSync(file);
      if (data.length >= V2_HEADER_SIZE + 18) {
        const l = data[data.length - 2] ^ 0xff;
        const r = data[data.length - 1] ^ 0xd9;
        if (l === r) xorCounts.set(l, (xorCounts.get(l) ?? 0) + 1);
      }
      if (templates.length < 3 && data.length >= V2_HEADER_SIZE + 16) {
        const blk = data.subarray(V2_HEADER_SIZE, V2_HEADER_SIZE + 16);
        const h = blk.toString("hex");
        if (!seenBlocks.has(h)) {
          seenBlocks.add(h);
          templates.push(Buffer.from(blk));
        }
      }
    } catch {}
    if (xorCounts.size >= 32 && templates.length >= 3) break;
  }

  let xorKey = -1;
  let best = 0;
  for (const [k, c] of xorCounts) {
    if (c > best) {
      best = c;
      xorKey = k;
    }
  }
  if (xorKey < 0 || templates.length === 0) throw Error("IMAGE_KEY_DERIVE_FAILED");

  const raw = path.basename(accountDir);
  const sep = raw.lastIndexOf("_");
  if (sep < 1 || raw.length - sep - 1 !== 4) throw Error("INVALID_ACCOUNT_DIR_SUFFIX");
  const suffix = Buffer.from(raw.slice(sep + 1), "hex");
  if (suffix.length !== 2) throw Error("INVALID_ACCOUNT_DIR_SUFFIX");

  for (const wxid of [raw.slice(0, sep), raw]) {
    for (let upper = 0; upper < 1 << 24; upper++) {
      const uin = ((upper << 8) | xorKey) >>> 0;
      const uinText = String(uin);
      const d = createHash("md5").update(uinText).digest();
      if (d[0] !== suffix[0] || d[1] !== suffix[1]) continue;
      const aesHex = createHash("md5").update(uinText + wxid).digest("hex");
      const aesKey = Buffer.from(aesHex.slice(0, 16), "ascii");
      let ok = true;
      for (const tpl of templates) {
        const dec = createDecipheriv("aes-128-ecb", aesKey, null);
        dec.setAutoPadding(false);
        const plain = Buffer.concat([dec.update(tpl), dec.final()]);
        if (!isImageHeader(plain)) {
          ok = false;
          break;
        }
      }
      if (ok) {
        const mat = { aes: aesKey, xor: xorKey };
        imageKeyCache.set(accountDir, mat);
        return mat;
      }
    }
  }
  throw Error("IMAGE_KEY_DERIVE_FAILED");
}

function decodeV2Dat(data: Buffer, key: ImageKeyMaterial): Buffer<ArrayBuffer> {
  if (data.length < V2_HEADER_SIZE || !data.subarray(0, V2_MAGIC.length).equals(V2_MAGIC)) {
    throw Error("INVALID_V2_IMAGE");
  }
  const aesSize = data.readUInt32LE(6);
  const xorSize = data.readUInt32LE(10);
  const alignedAES = aesSize + (16 - (aesSize % 16));
  const aesEnd = V2_HEADER_SIZE + alignedAES;
  const rawEnd = data.length - xorSize;
  if (aesEnd > rawEnd || rawEnd > data.length) throw Error("INVALID_V2_IMAGE_BOUNDS");

  const dec = createDecipheriv("aes-128-ecb", key.aes, null);
  dec.setAutoPadding(true);
  const plainAES = Buffer.concat([dec.update(data.subarray(V2_HEADER_SIZE, aesEnd)), dec.final()]);
  const rawMid = data.subarray(aesEnd, rawEnd);
  const tailLen = data.length - rawEnd;
  const out = Buffer.allocUnsafe(plainAES.length + rawMid.length + tailLen);
  plainAES.copy(out, 0);
  rawMid.copy(out, plainAES.length);
  const tailOffset = plainAES.length + rawMid.length;
  for (let i = 0; i < tailLen; i++) {
    out[tailOffset + i] = data[rawEnd + i] ^ key.xor;
  }
  return out;
}

async function readImage(file: string, accountDir: string, attachRoot: string, rejected: Map<string, string>) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size < 24) return;
  const version = [stat.ino, stat.size, stat.mtimeMs].join(":");
  if (rejected.get(file) === version || fs.realpathSync(file) !== file) return;
  if (stat.size > maxImage) return "large";
  const fd = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    let data = Buffer.alloc(stat.size);
    if ((await fd.read(data, 0, data.length, 0)).bytesRead !== data.length) return;
    if (data.length >= V2_HEADER_SIZE && data.subarray(0, V2_MAGIC.length).equals(V2_MAGIC)) {
      try {
        data = decodeV2Dat(data, deriveImageKey(accountDir, attachRoot));
      } catch {
        rejected.set(file, version);
        return;
      }
      if (data.length > maxImage) return "large";
    }
    if (data.toString("latin1", 0, 4) === "wxgf") {
      const jpeg = await convertWXGF(data);
      if (jpeg === "large") return "large";
      if (jpeg) return { data: jpeg, format: "jpeg" as const };
    } else {
      const format = imageFormat(data);
      if (format && (await decodeImage(data, format))) return { data, format };
      console.warn("[media]", format ? "IMAGE_DECODE_FAILED" : "IMAGE_FORMAT_UNSUPPORTED", format ?? "");
    }
    rejected.set(file, version);
  } finally {
    await fd.close();
  }
}

export function hasFullImage(accountDir: string, roomid: string, hashes: string[]): boolean {
  if (!hashes.length) return false;
  try {
    const realAccountDir = fs.realpathSync(accountDir);
    const root = path.join(realAccountDir, "msg", "attach", createHash("md5").update(roomid).digest("hex"));
    for (const { file } of candidates(root, hashes, false)) {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (stat?.isFile() && stat.size >= 24 && stat.size <= maxImage) return true;
    }
  } catch {}
  return false;
}

export type FetchImageOptions = {
  onNeedTrigger?: () => Promise<void>;
  timeoutMs?: number;
};

export async function fetchImage(
  accountDir: string,
  roomid: string,
  hashes: () => string[],
  signal: AbortSignal,
  options: FetchImageOptions = {},
) {
  const realAccountDir = fs.realpathSync(accountDir);
  const attachRoot = path.join(realAccountDir, "msg", "attach");
  const chat = createHash("md5").update(roomid).digest("hex");
  const root = path.join(attachRoot, chat);
  const rejected = new Map<string, string>();
  let tooLarge = false;

  async function scan(includePreview: boolean) {
    for (const { file, preview } of candidates(root, hashes(), includePreview)) {
      try {
        const image = await readImage(file, realAccountDir, attachRoot, rejected);
        if (image === "large") tooLarge = true;
        else if (image) return { ...image, preview };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return null;
  }

  signal.throwIfAborted();
  const immediate = await scan(false);
  if (immediate) return immediate;

  if (options.onNeedTrigger) {
    await sleep(500, undefined, { signal });
    const preloaded = await scan(false);
    if (preloaded) return preloaded;
    await options.onNeedTrigger();
  }

  const timeoutMs = options.timeoutMs ?? (options.onNeedTrigger ? 12000 : 2000);
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    signal.throwIfAborted();
    const last = Date.now() >= deadline;
    const found = await scan(last);
    if (found?.preview) console.warn("[media] IMAGE_PREVIEW_ONLY", tooLarge ? "oversize" : "no usable full image");
    if (found) return found;
    if (last) throw Error(tooLarge ? "MEDIA_TOO_LARGE" : "MEDIA_UNAVAILABLE");
    await sleep(250, undefined, { signal });
  }
}

const maxInboundFile = 50 * 1024 * 1024;

export async function fetchFile(
  accountDir: string,
  file: { filename: string; filesize?: number; md5: string },
  signal: AbortSignal,
) {
  const { filename, filesize, md5 } = file;
  if (filesize && filesize > maxInboundFile) throw Error("MEDIA_TOO_LARGE");
  if (!md5) throw Error("MEDIA_UNAVAILABLE");
  const root = path.join(fs.realpathSync(accountDir), "msg", "file");
  const normalized = filename.normalize();
  const { name, ext } = path.parse(normalized);
  const listings = new Map<string, { mtime: number; names: string[] }>();

  function matches(entry: string) {
    const value = entry.normalize();
    if (value === normalized) return true;
    if (!value.startsWith(name) || !value.endsWith(ext)) return false;
    return /^ ?\(\d+\)$/.test(value.slice(name.length, value.length - ext.length));
  }

  const rejected = new Map<string, string>();

  async function read(candidate: string) {
    signal.throwIfAborted();
    const stat = await fs.promises.lstat(candidate);
    if (!stat.isFile() || !stat.size || (filesize && stat.size !== filesize)) return;
    if (stat.size > maxInboundFile) throw Error("MEDIA_TOO_LARGE");
    const version = [stat.ino, stat.size, stat.ctimeMs].join(".");
    if (rejected.get(candidate) === version || await fs.promises.realpath(candidate) !== candidate) return;
    const fd = await fs.promises.open(candidate, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const current = await fd.stat();
      if (!current.isFile() || current.ino !== stat.ino || current.dev !== stat.dev || current.size !== stat.size) return;
      const data = Buffer.alloc(stat.size);
      for (let offset = 0; offset < data.length;) {
        signal.throwIfAborted();
        const { bytesRead } = await fd.read(data, offset, data.length - offset, offset);
        if (!bytesRead) return;
        offset += bytesRead;
      }
      if (createHash("md5").update(data).digest("hex") === md5) return data;
      rejected.set(candidate, version);
    } finally {
      await fd.close();
    }
  }

  const deadline = Date.now() + 5000;
  for (;;) {
    signal.throwIfAborted();
    try {
      if (await fs.promises.realpath(root) !== root) throw Error("MEDIA_UNAVAILABLE");
      const months = (await fs.promises.readdir(root)).filter(m => /^\d{4}-\d\d$/.test(m)).sort().reverse();
      for (const month of months) {
        const dir = path.join(root, month);
        const stat = await fs.promises.lstat(dir);
        if (!stat.isDirectory()) continue;
        let listing = listings.get(dir);
        if (!listing || listing.mtime !== stat.mtimeMs) {
          listing = { mtime: stat.mtimeMs, names: (await fs.promises.readdir(dir)).filter(matches) };
          listings.set(dir, listing);
        }
        for (const entry of listing.names) {
          const data = await read(path.join(dir, entry));
          if (data) return data;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (Date.now() >= deadline) throw Error("MEDIA_UNAVAILABLE");
    await sleep(500, undefined, { signal });
  }
}
