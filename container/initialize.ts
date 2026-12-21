import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { WEBOX_STATE_DIR: state, WEBOX_ROOT: root, HOME: home, XDG_RUNTIME_DIR: runtime } = process.env;
if (!state || !root || !home || !runtime) throw Error("MISSING_RUNTIME_PATH");

function directory(parent: string, name: string) {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw Error("UNSAFE_DIRECTORY");
  return dir;
}

const identity = join(state, "machine-id");
const id = existsSync(identity) ? readFileSync(identity, "utf8").trim() : "";
if (!/^[a-f0-9]{32}$/.test(id)) {
  writeFileSync(identity, randomUUID().replaceAll("-", "") + "\n", { mode: 0o600 });
}

const crash = join(directory(home, ".xwechat"), "crashinfo");
const info = lstatSync(crash, { throwIfNoEntry: false });
if (info?.isSymbolicLink()) unlinkSync(crash);
if (!info || info.isSymbolicLink()) symlinkSync(directory(runtime, "crashinfo"), crash);

try {
  const file = join(directory(directory(home, "xwechat_files"), "all_users"), "whatsnew.dat");
  const version = readFileSync(join(root, "wechat/.version"), "utf8").trim();
  if (!/^\d{1,10}(?:\.\d{1,10}){3}$/.test(version)) throw Error("INVALID_WECHAT_VERSION");
  const record = Buffer.concat([Buffer.from([0x0a, version.length]), Buffer.from(version)]);
  writeFileSync(file, record, { flag: "wx", mode: 0o600 });
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "EEXIST") console.warn("[entrypoint] Cannot initialize release notes", error);
}
