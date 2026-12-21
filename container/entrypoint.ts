import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const env = process.env;
const root = env.WEBOX_ROOT ||= "/webox";
const state = env.WEBOX_STATE_DIR ||= join(root, "state");
const runtime = env.XDG_RUNTIME_DIR ||= join(root, "runtime");
const framebuffer = env.WEBOX_XVFB_FBDIR ||= join(runtime, "xvfb");
const display = env.DISPLAY ||= ":1";
const home = env.HOME = env.WEBOX_HOME ||= join(state, "home");
const wechat = env.WECHAT_BIN ||= join(root, "wechat/opt/wechat/wechat");

const children: Bun.Subprocess[] = [];
let stopping = false;

async function stop(code: number) {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
  const timeout = setTimeout(() => {
    for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
  }, 5000);
  await Promise.allSettled(children.map(child => child.exited));
  clearTimeout(timeout);
  process.exit(code);
}

function start(command: string[], critical = true) {
  if (stopping) return;
  const child = Bun.spawn(["gosu", "webox", ...command], { env: { ...env }, stdout: "inherit", stderr: "inherit" });
  children.push(child);
  child.exited.then(code => {
    if (critical && !stopping) {
      console.error("[entrypoint] process exited", command[0], code);
      void stop(code || 1);
    }
  });
}

function prepare() {
  for (const dir of [state, home, runtime, framebuffer]) mkdirSync(dir, { recursive: true });
  execFileSync("chown", ["webox:webox", runtime, framebuffer]);
  for (const dir of [state, home]) {
    if (spawnSync("gosu", ["webox", "test", "-w", dir]).status !== 0) {
      execFileSync("chown", ["webox:webox", dir]);
    }
  }
  chmodSync(runtime, 0o700);
  execFileSync("install", ["-d", "-m", "1777", "/tmp/.X11-unix"]);
  execFileSync("gosu", ["webox", process.execPath, join(import.meta.dir, "initialize.ts")], { stdio: "inherit" });
  const id = readFileSync(join(state, "machine-id"), "utf8").trim();
  if (!/^[a-f0-9]{32}$/.test(id)) throw Error("INVALID_MACHINE_ID");
  for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) writeFileSync(file, id + "\n");
}

process.on("SIGTERM", () => void stop(143));
process.on("SIGINT", () => void stop(130));

try {
  prepare();
  start(["Xvfb", display, "-screen", "0", env.WEBOX_SCREEN || "1280x800x24", "-fbdir", framebuffer, "-nolisten", "tcp"]);
  const deadline = Date.now() + 10000;
  while (spawnSync("gosu", ["webox", "xdotool", "getdisplaygeometry"], { env }).status !== 0) {
    if (Date.now() >= deadline) throw Error("DISPLAY_UNAVAILABLE");
    await Bun.sleep(100);
  }
  start(["openbox"]);
  start(["x11vnc", "-display", display, "-forever", "-shared", "-nopw", "-noshm", "-listen", "127.0.0.1", "-rfbport", "5900"]);
  start(["xsettingsd", "--config=" + join(import.meta.dir, "xsettingsd.conf")], false);
  start([process.execPath, join(import.meta.dir, "server.ts")]);
  start(["dbus-run-session", "--", wechat]);
} catch (error) {
  console.error("[entrypoint] startup failed", error);
  await stop(1);
}
