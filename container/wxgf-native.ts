import { dlopen } from "bun:ffi";
import path from "node:path";
import { maxImage } from "./wxgf";

const dir = path.dirname(process.env.WECHAT_BIN || "/webox/wechat/opt/wechat/wechat");
const codec = dlopen(path.join(dir, "libvoipCodec.so"), {
  wxam_dec_wxam2pic_5: { args: ["ptr", "i32", "ptr", "ptr", "ptr"], returns: "i32" },
});
const input = Buffer.from(await Bun.stdin.arrayBuffer());
if (!input.length || input.length > maxImage) process.exit(1);
let capacity = Math.min(maxImage, Math.max(1 << 20, input.length * 4));
for (let attempt = 0; attempt < 2; attempt++) {
  const options = new BigUint64Array(4);
  const output = Buffer.alloc(capacity);
  const size = new Int32Array([capacity]);
  const result = codec.symbols.wxam_dec_wxam2pic_5(input, input.length, output, size, options);
  if (!attempt && result === -206 && size[0] > capacity && size[0] <= maxImage) {
    capacity = size[0];
    continue;
  }
  if (result || size[0] < 1 || size[0] > capacity) throw Error("WXGF native result " + result);
  await Bun.write(Bun.stdout, output.subarray(0, size[0]));
  break;
}
