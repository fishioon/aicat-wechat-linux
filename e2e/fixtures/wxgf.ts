import { execFileSync } from "node:child_process";

function video(source: string, count: number, gif = false) {
  return execFileSync("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", source, "-frames:v", String(count), "-threads", "1",
    ...(gif ? ["-f", "gif"] : ["-c:v", "libx265", "-x265-params", "pools=none:log-level=error", "-f", "hevc"]),
    "pipe:1",
  ]);
}

function wrap(width: number, height: number, video: Buffer, delays: number[] = []) {
  const header = Buffer.alloc(28);
  header.write("wxgf");
  header[4] = 19;
  header.writeUInt16BE(2, 5);
  header.writeUInt16BE(width, 7);
  header.writeUInt16BE(height, 9);
  header.writeUInt16BE(Math.max(0, delays.length - 1), 11);
  header[16] = 64;
  header[17] = delays.length ? 40 : 2;
  header[18] = 160;
  header.writeUInt32BE(video.length + 9, 20);
  header.writeUInt32BE(video.length, 24);
  const timing = delays.map((ms) => {
    const block = Buffer.alloc(22);
    block.writeUInt16BE(ms);
    block.writeUInt32BE(16, 2);
    block.writeUInt32BE(256, 6);
    return block;
  });
  return Buffer.concat([header, video, ...timing]);
}

export function wxgfSamples() {
  const motion = "testsrc2=size=160x120:rate=10";
  return {
    large: wrap(1080, 3430, video("testsrc2=size=1080x3430", 1)),
    animation: wrap(160, 120, video(motion, 3), [75, 115, 0]),
    gif: video(motion, 3, true),
  };
}
