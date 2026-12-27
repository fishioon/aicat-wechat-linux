import path from "node:path";

export const maxImage = 10 << 20;

async function nativeJPEG(data: Buffer) {
  if (process.platform !== "linux") return;
  const dir = path.dirname(process.env.WECHAT_BIN || "/webox/wechat/opt/wechat/wechat");
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "wxgf-native.ts")], {
    env: { WECHAT_BIN: process.env.WECHAT_BIN, LD_PRELOAD: "libz.so.1:" + path.join(dir, "libvoipComm.so") },
    stdin: data, stdout: "pipe", stderr: "ignore", timeout: 10000, killSignal: "SIGKILL",
  });
  const [code, bytes] = await Promise.all([child.exited, Bun.readableStreamToBytes(child.stdout)]);
  if (code === 0 && bytes.length <= maxImage && bytes[0] === 255 && bytes[1] === 216) {
    const jpeg = Buffer.from(bytes);
    const end = jpeg.length >= 26 && jpeg.readUInt32BE(jpeg.length - 24) === 0xe1e6f845 ? jpeg.length - 24 : jpeg.length;
    if (jpeg.readUInt16BE(end - 2) === 0xffd9) return jpeg.subarray(0, end);
  }
  console.warn("[media] WXGF_NATIVE_FAILED", code, child.signalCode ?? "");
}

function timingBlock(data: Buffer, pos: number) {
  if (pos + 20 > data.length || data.readUInt32BE(pos + 4) !== 256) return 0;
  const size = data.readUInt32BE(pos);
  return size >= 16 && pos + 4 + size <= data.length ? size + 4 : 0;
}

function readTiming(data: Buffer, delays: number[]) {
  for (let i = 0; i + 20 <= data.length;) {
    const delay = data.readUInt16BE(i);
    const timed = timingBlock(data, i + 2);
    if (timed && (!delay || (delay >= 10 && delay <= 1000))) {
      delays.push(delay);
      i += 2 + timed;
    } else {
      const size = timingBlock(data, i);
      if (size) delays.push(0);
      i += size || 1;
    }
  }
}

function animationStream(data: Buffer, marker: Buffer) {
  const parts: Buffer[] = [];
  const delays: number[] = [];
  let end = data[4];
  for (let pos = end + 4; pos < data.length;) {
    const start = data.indexOf(marker, pos);
    if (start < 0) break;
    pos = start + marker.length;
    const size = data.readUInt32BE(start - 4);
    if (size < marker.length + 3 || start + size > data.length) continue;
    readTiming(data.subarray(end, start - 4), delays);
    end = start + size;
    parts.push(data.subarray(start, end));
    pos = end + 4;
  }
  if (!parts.length) return;
  readTiming(data.subarray(end), delays);
  return { video: Buffer.concat(parts), delays };
}

function defaultDelay(data: Buffer) {
  if (data[4] >= 21 && data[18]) return Math.max(10, Math.floor(1000 / data[18]));
  if ((data[4] === 19 || data[4] === 20) && data[17] >= 5) return data[17] * 2;
  return 50;
}

function colorTable(flags: number) {
  return flags & 128 ? 6 << (flags & 7) : 0;
}

function applyDelays(gif: Buffer, count: number, delays: number[], fallback: number) {
  let frame = 0, elapsed = 0, delayOffset = 0;
  for (let pos = 13 + colorTable(gif[10]); pos < gif.length;) {
    const kind = gif[pos++];
    if (kind === 0x3b) return frame === count && pos === gif.length;
    if (kind === 0x21) {
      if (gif[pos++] === 0xf9) {
        if (gif[pos] !== 4 || pos + 6 > gif.length) return false;
        delayOffset = pos + 2;
      }
    } else if (kind === 0x2c) {
      if (!delayOffset || frame >= count) return false;
      const next = elapsed + (delays[frame++] || fallback);
      gif.writeUInt16LE(Math.round(next / 10) - Math.round(elapsed / 10), delayOffset);
      elapsed = next;
      delayOffset = 0;
      pos += 10 + colorTable(gif[pos + 8]);
    } else return false;
    while (pos < gif.length && gif[pos]) pos += 1 + gif[pos];
    pos++;
  }
  return false;
}

async function transcode(data: Buffer, pixels: number, output: string[]) {
  const proc = Bun.spawn([
    "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-abort_on", "empty_output",
    "-protocol_whitelist", "pipe", "-f", "hevc", "-threads", "2",
    "-max_pixels", String(pixels), "-i", "pipe:0", ...output, "-fs", String(maxImage), "pipe:1",
  ], { stdin: data, stdout: "pipe", stderr: "ignore", timeout: 12000, killSignal: "SIGKILL" });
  const [code, bytes] = await Promise.all([proc.exited, Bun.readableStreamToBytes(proc.stdout)]);
  if (bytes.length > maxImage) return "large";
  if (code === 0) return Buffer.from(bytes);
}

async function animation(data: Buffer, width: number, height: number, count: number) {
  if (width * height * count > (96 << 20)) return "large";
  const stream = animationStream(data, Buffer.from([0, 0, 0, 1])) ?? animationStream(data, Buffer.from([0, 0, 1]));
  if (!stream || (stream.delays.length && stream.delays.length !== count)) return;
  const gif = await transcode(stream.video, width * height + Math.max(width, height) * 64 + 4096, [
    "-filter_complex_threads", "1", "-filter_complex",
    `trim=end_frame=${count + 1},crop=${width}:${height}:0:0:exact=1,split[frames][palette];[palette]palettegen[p];[frames][p]paletteuse`,
    "-vsync", "0", "-frames:v", String(count + 1), "-loop", "0", "-f", "gif",
  ]);
  if (!gif || gif === "large") return gif;
  if (gif.length < 14 || gif.toString("ascii", 0, 3) !== "GIF" || gif.readUInt16LE(6) !== width || gif.readUInt16LE(8) !== height) return;
  if (applyDelays(gif, count, stream.delays, defaultDelay(data))) return gif;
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

export async function convertWXGF(data: Buffer) {
  if (data.length > maxImage) return "large";
  if (data.length < 17 || data.toString("latin1", 0, 4) !== "wxgf") return;
  const width = data.readUInt16BE(7), height = data.readUInt16BE(9);
  const count = data.readUInt16BE(11) + 1;
  if (data[4] >= 17 && data[4] < data.length && width && height) {
    if (count > 1) return animation(data, width, height, count);
    if (width * height > 40000000) return "large";
    const jpeg = await nativeJPEG(data);
    if (jpeg) return jpeg;
  }
  const frame = wxgfFrame(data);
  if (frame) return transcode(frame, 40000000, [
    "-frames:v", "1", "-threads", "1", "-c:v", "mjpeg", "-q:v", "2", "-pix_fmt", "yuvj444p", "-f", "image2pipe",
  ]);
}
