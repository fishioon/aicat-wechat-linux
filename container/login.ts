import { timingSafeEqual } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import type { Server, ServerWebSocket } from "bun";

export type Viewer = { socket?: Socket };

const iconFile = Bun.file("/webox/wechat/usr/share/icons/hicolor/128x128/apps/wechat.png");
export const icon = await iconFile.exists() ? "data:image/png;base64," + Buffer.from(await iconFile.arrayBuffer()).toString("base64") : undefined;

const page = `<!doctype html>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Linux 微信 · AICat</title>
<link rel="icon" type="image/png" sizes="128x128" href="${icon || "data:,"}">
<style>
html,body,#screen{height:100%;margin:0;background:#191c20;color:#fff;font:15px/1.5 system-ui}
#screen{display:grid;place-items:center}
form{display:flex;flex-direction:column;gap:10px;width:min(340px,88vw);padding:24px;background:#23272e;border-radius:10px}
input{padding:10px 12px;border:1px solid #3c424d;border-radius:6px;background:#16191e;color:#fff;font:inherit}
button{padding:10px;border:0;border-radius:6px;background:#07c160;color:#fff;font:600 15px system-ui;cursor:pointer}
p{margin:0;color:#f87171;font-size:13px}
</style>
<div id="screen"></div>
<script type="module">
import RFB from "/core/rfb.js";
const KEY = "aicat_wechat_token";
const target = document.getElementById("screen");
const fromHash = location.hash.slice(1).trim();
if (fromHash) {
  localStorage.setItem(KEY, fromHash);
  history.replaceState(null, "", "/");
}
function showForm(msg = "") {
  target.innerHTML = "";
  const form = document.createElement("form");
  const input = document.createElement("input");
  input.type = "password";
  input.placeholder = "输入 Token";
  input.autocomplete = "current-password";
  input.required = true;
  const btn = document.createElement("button");
  btn.textContent = "进入微信";
  form.append(input, btn);
  if (msg) {
    const p = document.createElement("p");
    p.textContent = msg;
    form.append(p);
  }
  form.onsubmit = (e) => {
    e.preventDefault();
    const v = input.value.trim();
    if (!v) return;
    localStorage.setItem(KEY, v);
    connect(v);
  };
  target.append(form);
  input.focus();
}
function connect(token) {
  target.innerHTML = "";
  let connected = false;
  const url = new URL("/websockify", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const rfb = new RFB(target, url.href, { wsProtocols: ["binary", token] });
  rfb.scaleViewport = true;
  rfb.addEventListener("connect", () => { connected = true; });
  rfb.addEventListener("disconnect", () => {
    if (!connected) {
      localStorage.removeItem(KEY);
      showForm("Token 无效或连接失败，请重新输入");
    } else {
      showForm("连接已断开，请重新进入");
    }
  });
}
const saved = localStorage.getItem(KEY);
if (saved) connect(saved);
else showForm();
</script>`;

export function browser(request: Request, server: Server<Viewer>, url: URL, expectedToken: Buffer) {
  if (request.method !== "GET") return new Response(null, { status: 405 });
  if (url.pathname === "/" || url.pathname === "/login")
    return new Response(page, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'",
      },
    });
  if (/^\/(core|vendor)\/(?:[\w.-]+\/)*[\w.-]+\.js$/.test(url.pathname)) {
    return new Response(Bun.file("/usr/share/novnc" + url.pathname), {
      headers: { "Content-Type": "text/javascript" },
    });
  }
  if (url.pathname !== "/websockify") return new Response(null, { status: 404 });
  const origin = request.headers.get("origin");
  const host = request.headers.get("host");
  const protocols = request.headers
    .get("sec-websocket-protocol")
    ?.split(",")
    .map((s) => s.trim());
  const provided = Buffer.from(protocols?.[1] ?? "");
  if (
    !host ||
    (origin !== "https://" + host && origin !== "http://" + host) ||
    protocols?.[0] !== "binary" ||
    provided.length !== expectedToken.length ||
    !timingSafeEqual(provided, expectedToken)
  )
    return new Response(null, { status: 403 });
  if (!server.upgrade(request, { data: {}, headers: { "Sec-WebSocket-Protocol": "binary" } })) {
    return new Response(null, { status: 400 });
  }
}

export const websocket = {
  open(ws: ServerWebSocket<Viewer>) {
    const socket = (ws.data.socket = createConnection({ host: "127.0.0.1", port: 5900 }));
    socket.on("data", (data) => {
      const result = ws.sendBinary(Buffer.from(data));
      if (result < 0) socket.pause();
      if (!result) socket.destroy();
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => ws.close());
  },
  message(ws: ServerWebSocket<Viewer>, data: string | Buffer) {
    const socket = ws.data.socket;
    if (!socket || typeof data === "string" || socket.writableLength > 1024 * 1024) return ws.close();
    socket.write(data);
  },
  drain(ws: ServerWebSocket<Viewer>) {
    ws.data.socket?.resume();
  },
  close(ws: ServerWebSocket<Viewer>) {
    ws.data.socket?.destroy();
  },
};
