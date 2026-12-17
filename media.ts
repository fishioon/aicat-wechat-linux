import fs from "node:fs";
import path from "node:path";
import { createDecipheriv, createHash } from "node:crypto";
import type { DBProxyClient } from "./db-proxy";

const V2_MAGIC = Buffer.from([0x07, 0x08, 0x56, 0x32, 0x08, 0x07]);
const V2_HEADER_SIZE = 15;
const THUMB_WAIT_MS = 3000;

export type ImageKeyMaterial = {
  aes: Buffer;
  xor: number;
};

export type MediaResult = {
  path: string;
  md5sum: string;
  thumbnail: boolean;
  contentType: string;
};

const imageKeyCache = new Map<string, ImageKeyMaterial>();

function imageContentType(data: Buffer): string {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (
    data.length >= 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return "image/png";
  }
  if (data.length >= 6) {
    const head = data.subarray(0, 6).toString("ascii");
    if (head === "GIF87a" || head === "GIF89a") return "image/gif";
  }
  if (
    data.length >= 12 &&
    data.subarray(0, 4).toString("ascii") === "RIFF" &&
    data.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return "";
}

function imageExtension(contentType: string): string {
  switch (contentType) {
    case "image/jpeg":
      return ".jpg";
    case "image/png":
      return ".png";
    case "image/gif":
      return ".gif";
    case "image/webp":
      return ".webp";
    default:
      return ".bin";
  }
}

function extractResourceMD5(packed: Buffer): string {
  const marker = Buffer.from([0x12, 0x22, 0x0a, 0x20]);
  const idx = packed.indexOf(marker);
  if (idx >= 0 && idx + marker.length + 32 <= packed.length) {
    const cand = packed.subarray(idx + marker.length, idx + marker.length + 32).toString("ascii");
    if (/^[0-9a-f]{32}$/i.test(cand)) return cand.toLowerCase();
  }
  const text = packed.toString("latin1");
  const m = /[0-9a-fA-F]{32}/.exec(text);
  return m ? m[0].toLowerCase() : "";
}

export async function lookupResourceImageMD5(
  proxy: DBProxyClient,
  dbDir: string,
  keys: Record<string, string>,
  roomid: string,
  localId: number,
  createTimeSec: number,
): Promise<string> {
  const keyHex = keys["message/message_resource.db"];
  const full = path.join(dbDir, "message", "message_resource.db");
  if (!keyHex || !fs.existsSync(full)) return "";
  const chat = await proxy.queryOne<{ rowid: bigint }>(
    full,
    keyHex,
    "SELECT rowid FROM ChatName2Id WHERE user_name=? LIMIT 1",
    [roomid],
  );
  if (!chat) return "";
  const row = await proxy.queryOne<{ packed_info: Buffer | null }>(
    full,
    keyHex,
    `SELECT packed_info FROM MessageResourceInfo
      WHERE chat_id=? AND message_local_id=?
        AND (message_local_type=3 OR message_local_type % 4294967296=3)
        AND message_create_time=?
      ORDER BY rowid DESC LIMIT 1`,
    [chat.rowid, BigInt(localId), BigInt(createTimeSec)],
  );
  if (!row?.packed_info) return "";
  return extractResourceMD5(row.packed_info);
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
        if (!imageContentType(plain) && plain.subarray(0, 4).toString("ascii") !== "wxgf") {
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

function decodeV2Dat(data: Buffer, key: ImageKeyMaterial): Buffer {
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
  const xorTail = Buffer.allocUnsafe(data.length - rawEnd);
  for (let i = 0; i < xorTail.length; i++) {
    xorTail[i] = data[rawEnd + i] ^ key.xor;
  }
  return Buffer.concat([plainAES, rawMid, xorTail]);
}

function findImageDats(attachRoot: string, roomid: string, md5Value: string): string[] {
  const chatDir = path.join(attachRoot, createHash("md5").update(roomid).digest("hex"));
  if (!fs.existsSync(chatDir)) return [];
  const months = fs
    .readdirSync(chatDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .reverse();

  const now = Date.now();
  for (const month of months) {
    const found: string[] = [];
    for (const suffix of ["_h.dat", ".dat", "_t.dat"]) {
      const full = path.join(chatDir, month, "Img", md5Value + suffix);
      if (!fs.existsSync(full)) continue;
      const st = fs.statSync(full);
      if (!st.isFile() || st.size <= 0) continue;
      if (suffix === "_t.dat" && now < st.mtimeMs + THUMB_WAIT_MS) continue;
      found.push(full);
    }
    if (found.length > 0) return found;
  }
  return [];
}

export async function extractImageToDirectory(
  proxy: DBProxyClient,
  dbDir: string,
  keys: Record<string, string>,
  params: { roomid: string; localId: number; createTimeSec: number; md5sum?: string },
  destDir: string,
): Promise<MediaResult | null> {
  const accountDir = path.dirname(dbDir);
  const attachRoot = path.join(accountDir, "msg", "attach");
  const resourceMD5 = await lookupResourceImageMD5(proxy, dbDir, keys, params.roomid, params.localId, params.createTimeSec);
  const md5Value = (resourceMD5 || params.md5sum || "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(md5Value)) return null;

  const datPaths = findImageDats(attachRoot, params.roomid, md5Value);
  if (datPaths.length === 0) return null;

  const key = deriveImageKey(accountDir, attachRoot);
  for (const datPath of datPaths) {
    try {
      const raw = fs.readFileSync(datPath);
      const decoded = decodeV2Dat(raw, key);
      const ct = imageContentType(decoded);
      if (!ct) continue;
      const filename = md5Value + imageExtension(ct);
      const dest = path.join(destDir, filename);
      fs.writeFileSync(dest, decoded, { mode: 0o600 });
      return {
        path: filename,
        md5sum: createHash("md5").update(decoded).digest("hex"),
        thumbnail: datPath.endsWith("_t.dat"),
        contentType: ct,
      };
    } catch {}
  }
  return null;
}
