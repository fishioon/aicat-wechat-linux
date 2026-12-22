import fs from "node:fs";
import { pathToFileURL } from "node:url";

export type SendUIItem =
  | { kind: "text"; text: string }
  | { kind: "image"; containerPath: string; contentType: string }
  | { kind: "file"; containerPath: string };

function detectDisplay(): string {
  const existing = process.env.DISPLAY?.trim();
  if (existing) return existing;
  try {
    for (const entry of fs.readdirSync("/tmp/.X11-unix")) {
      if (entry.startsWith("X")) return ":" + entry.slice(1);
    }
  } catch {}
  return ":1";
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, `'"'"'`) + "'";
}

function toBase64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

function prelude(display: string): string[] {
  return [
    "set -e",
    `export DISPLAY=${shellQuote(display)}`,
    `command -v xclip >/dev/null 2>&1 || { echo "xclip not installed" >&2; exit 127; }`,
    `command -v xdotool >/dev/null 2>&1 || { echo "xdotool not installed" >&2; exit 127; }`,
    `clip_pid=""`,
    `cleanup_clip() { if [ -n "\${clip_pid:-}" ]; then kill "$clip_pid" 2>/dev/null || true; wait "$clip_pid" 2>/dev/null || true; clip_pid=""; fi; }`,
    `set_clip() { cleanup_clip; printf '%s' "$1" | base64 -d | xclip -selection clipboard -target UTF8_STRING -loops 5 -i >/dev/null 2>&1 & clip_pid=$!; sleep 0.25; }`,
    `paste_clip() { xdotool key --clearmodifiers ctrl+v; for i in $(seq 1 30); do if ! kill -0 "$clip_pid" 2>/dev/null; then wait "$clip_pid" 2>/dev/null || true; clip_pid=""; sleep 0.1; return 0; fi; sleep 0.1; done; echo "wechat did not read clipboard" >&2; return 3; }`,
    `trap cleanup_clip EXIT`,
    `win="$(xdotool search --onlyvisible --class 'wechat' 2>/dev/null | tail -n1 || true)"`,
    `[ -n "$win" ] || win="$(xdotool search --onlyvisible --name '微信' 2>/dev/null | tail -n1 || true)"`,
    `[ -n "$win" ] || win="$(xdotool search --onlyvisible --name 'WeChat' 2>/dev/null | tail -n1 || true)"`,
    `[ -n "$win" ] || { echo "visible WeChat window not found" >&2; exit 2; }`,
    `xdotool windowactivate "$win"`,
    `sleep 0.2`,
  ];
}

function openChatSteps(searchBase64: string): string[] {
  return [
    `main_win="$(xdotool search --onlyvisible --class 'wechat' 2>/dev/null | tail -n1 || true)"`,
    `if [ -n "$main_win" ]; then win="$main_win"; xdotool windowactivate "$win"; xdotool windowraise "$win" 2>/dev/null || true; sleep 0.2; fi`,
    `xdotool key --clearmodifiers ctrl+f`,
    `sleep 0.3`,
    `xdotool key --clearmodifiers ctrl+a BackSpace`,
    `sleep 0.2`,
    `set_clip ${shellQuote(searchBase64)}`,
    `paste_clip`,
    `sleep 1.8`,
    `xdotool key --clearmodifiers Return`,
    `sleep 1.5`,
  ];
}

export async function checkMainWindow(display = detectDisplay()): Promise<boolean> {
  const proc = Bun.spawn(
    ["xdotool", "search", "--onlyvisible", "--class", "wechat", "getwindowgeometry", "--shell", "%@"],
    { env: { ...process.env, DISPLAY: display }, stdout: "pipe", stderr: "ignore" },
  );
  const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
  if (code !== 0) return false;
  let win = "";
  let width = -1;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("WINDOW=")) {
      win = line.slice("WINDOW=".length).trim();
      width = -1;
    } else if (line.startsWith("WIDTH=")) {
      width = Number.parseInt(line.slice("WIDTH=".length), 10);
    } else if (line.startsWith("HEIGHT=")) {
      const height = Number.parseInt(line.slice("HEIGHT=".length), 10);
      if (win && width >= 700 && height >= 500) return true;
      width = -1;
    }
  }
  return false;
}

async function runBash(script: string, timeoutSeconds: number): Promise<void> {
  const proc = Bun.spawn(["timeout", `${timeoutSeconds}s`, "bash", "-lc", script], {
    stdout: "ignore",
    stderr: "ignore",
  });
  if ((await proc.exited) !== 0) throw Error("UI_SEND_FAILED");
}

export async function openChatUI(searchTerm: string): Promise<void> {
  const display = detectDisplay();
  if (!(await checkMainWindow(display))) throw Error("WECHAT_SESSION_UNAVAILABLE");
  const steps = [...prelude(display), ...openChatSteps(toBase64(searchTerm)), "xdotool key --clearmodifiers ctrl+2", "sleep 0.2"];
  await runBash(steps.join("; "), 30);
}

export async function sendUI(searchTerm: string, item: SendUIItem) {
  const display = detectDisplay();
  const steps = [...prelude(display), ...openChatSteps(toBase64(searchTerm))];

  if (item.kind === "text") {
    steps.push(`set_clip ${shellQuote(toBase64(item.text))}`, "paste_clip", "sleep 0.2");
  } else if (item.kind === "image") {
    steps.push(
      "cleanup_clip",
      `xclip -selection clipboard -target ${shellQuote(item.contentType)} -loops 5 -i ${shellQuote(item.containerPath)} >/dev/null 2>&1 & clip_pid=$!`,
      "sleep 0.25",
      "paste_clip",
      "sleep 1",
    );
  } else if (item.kind === "file") {
    const uri = pathToFileURL(item.containerPath).href + "\r\n";
    steps.push(
      "cleanup_clip",
      `printf '%s' ${shellQuote(toBase64(uri))} | base64 -d | xclip -selection clipboard -target text/uri-list -loops 5 -i >/dev/null 2>&1 & clip_pid=$!`,
      "sleep 0.25",
      "paste_clip",
      "sleep 1",
    );
  }
  steps.push("xdotool key --clearmodifiers Return", "sleep 0.7");
  steps.push("xdotool key --clearmodifiers ctrl+2", "sleep 0.2");
  await runBash(steps.join("; "), 80);
}
