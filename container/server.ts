import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { openAccount, session } from "./data";
import { ensureKeys } from "./key-init";
import { outgoingAttachment } from "./media";
import { browser, icon, websocket, type Viewer } from "./login";
import { closeAll } from "./wx-db-proxy";
import { sendUI } from "./wx-send";

const state = process.env.WEBOX_STATE_DIR!;
function loadToken(): string {
  const fromEnv = process.env.WECHAT_TOKEN?.trim();
  if (fromEnv) {
    if (!/^[\x21-\x7e]{8,256}$/.test(fromEnv)) throw Error("INVALID_SERVICE_TOKEN");
    return fromEnv;
  }
  const tokenFile = process.env.WECHAT_TOKEN_FILE || path.join(state, "api-token");
  if (fs.existsSync(tokenFile)) {
    const saved = fs.readFileSync(tokenFile, "utf8").trim();
    if (!/^[\x21-\x7e]{8,256}$/.test(saved)) throw Error("INVALID_SERVICE_TOKEN");
    return saved;
  }
  const generated = randomBytes(32).toString("hex");
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(tokenFile, generated + "\n", { mode: 0o600 });
  console.log("[server] API token saved to", tokenFile);
  return generated;
}
const token = loadToken();
const tokenBuf = Buffer.from(token);
const expected = Buffer.from("Bearer " + token);
const maxFile = 32 * 1024 * 1024;
const longPollMs = 30000;
const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const fail = (error: string, status = 400, url?: string) => json(url ? { error, url } : { error }, status);

const maxPendingSends = 16;
let pendingSends = 0;
let sendQueue = Promise.resolve();
const recentRequests = new Map<string, number>();

function rememberRequest(id: string): boolean {
  const now = Date.now();
  for (const [k, ts] of recentRequests) {
    if (now - ts > 600000) recentRequests.delete(k);
  }
  if (recentRequests.has(id)) return false;
  recentRequests.set(id, now);
  return true;
}

function requestAccount(request: Request) {
  return openAccount(decodeURIComponent(request.headers.get("X-Aicat-Account") ?? ""));
}

async function api(request: Request, url: URL) {
  const auth = Buffer.from(request.headers.get("authorization") ?? "");
  if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return fail("SERVICE_UNAUTHORIZED", 401);
  const route = url.pathname.slice(4);

  if (request.method === "POST" && route === "connect") {
    const current = await session();
    if (!current) {
      return fail("请先登录微信", 503, "/login#" + token);
    }
    const init = ensureKeys(current.account, current.dir);
    if (init.status === "initializing") {
      return fail("正在初始化微信数据库…", 503);
    }
    if (init.status === "failed") {
      return fail(init.error, 500);
    }
    return json({
      id: "wechat-linux",
      name: "微信",
      icon,
      capabilities: ["rooms", "send", "media", "native_cursor"],
      me: { id: current.account },
    });
  }

  if (request.method === "GET" && route === "messages") {
    const cursor = url.searchParams.get("cursor") ?? "";
    const deadline = Date.now() + longPollMs;
    while (true) {
      const acc = await requestAccount(request);
      const result = acc.poll(cursor);
      if (result.messages.length > 0 || result.cursor !== cursor || Date.now() >= deadline) {
        return json(result);
      }
      if (request.signal.aborted) return json(result);
      await sleep(500, undefined, { signal: request.signal }).catch(() => {});
      if (request.signal.aborted) return json(result);
    }
  }

  if (request.method === "GET" && route === "room") {
    const roomid = url.searchParams.get("roomid") ?? "";
    if (!roomid) return fail("INVALID_REQUEST", 400);
    const acc = await requestAccount(request);
    const found = acc.room(roomid);
    if (!found) return fail("ROOM_NOT_FOUND", 404);
    return json(found);
  }

  if (request.method === "GET" && route === "media") {
    const mediaID = url.searchParams.get("media_id") ?? "";
    const acc = await requestAccount(request);
    const { data, format, preview } = await acc.media(mediaID, request.signal);
    const name = (preview ? "image-preview." : "image.") + (format === "jpeg" ? "jpg" : format);
    return new Response(data, {
      headers: {
        "Content-Type": "image/" + format,
        "Content-Disposition": `attachment; filename="${name}"`,
        "Cache-Control": "no-store",
      },
    });
  }

  if (request.method === "POST" && route === "messages") {
    if (pendingSends >= maxPendingSends) return fail("SEND_BUSY", 429);
    pendingSends++;
    const run = sendQueue.then(() => sendMessage(request));
    const release = () => { pendingSends--; };
    sendQueue = run.then(release, release);
    return run;
  }

  return fail("NOT_FOUND", 404);
}

async function sendMessage(request: Request) {
  request.signal.throwIfAborted();
  const contentType = request.headers.get("content-type") ?? "";
  let body: {
    request_id?: string;
    roomid?: string;
    reply_to?: string;
    mention_ids?: string[];
    msgtype?: string;
    text?: { content?: string };
  };
  let attachment: File | null = null;
  if (contentType.startsWith("multipart/form-data;")) {
    const form = await request.formData();
    const rawMeta = form.get("message");
    const rawFile = form.get("attachment");
    if (typeof rawMeta !== "string" || !(rawFile instanceof File)) return fail("INVALID_REQUEST", 400);
    body = JSON.parse(rawMeta);
    attachment = rawFile;
  } else {
    body = (await request.json()) as typeof body;
  }
  if (!body || typeof body.roomid !== "string" || !body.roomid || typeof body.request_id !== "string" || !body.request_id) {
    return fail("INVALID_REQUEST", 400);
  }
  if (body.reply_to || (Array.isArray(body.mention_ids) && body.mention_ids.length > 0)) {
    return fail("UNSUPPORTED_REPLY_OR_MENTION", 400);
  }
  if (!rememberRequest(body.request_id)) {
    return json({});
  }
  let temporary = "";
  try {
    const acc = await requestAccount(request);
    request.signal.throwIfAborted();
    const term = acc.recipient(body.roomid);
    if (!attachment && body.msgtype === "text" && typeof body.text?.content === "string" && body.text.content.trim() && Buffer.byteLength(body.text.content) <= 4000) {
      await sendUI(term, { kind: "text", text: body.text.content });
      return json({});
    }
    if (
      attachment &&
      (body.msgtype === "file" || body.msgtype === "image") &&
      attachment.size <= maxFile &&
      !/[\\/\x00-\x1f]/.test(attachment.name) &&
      !["", ".", ".."].includes(attachment.name)
    ) {
      temporary = fs.mkdtempSync(path.join(process.env.XDG_RUNTIME_DIR || "/tmp", "outbox-"));
      const target = path.join(temporary, attachment.name);
      await Bun.write(target, attachment);
      const item = await outgoingAttachment(target, attachment);
      request.signal.throwIfAborted();
      await sendUI(term, item);
      return json({});
    }
    recentRequests.delete(body.request_id);
    return fail("INVALID_REQUEST", 400);
  } catch (e) {
    recentRequests.delete(body.request_id);
    throw e;
  } finally {
    if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
  }
}

const server = Bun.serve<Viewer>({
  port: 8080,
  hostname: "0.0.0.0",
  idleTimeout: 120,
  maxRequestBodySize: maxFile + 65536,
  websocket,
  async fetch(request, server) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/v1/")) return browser(request, server, url, tokenBuf);
    try {
      return await api(request, url);
    } catch (e) {
      const code = e instanceof Error ? e.message : "";
      if (e instanceof SyntaxError || e instanceof TypeError || code === "INVALID_REQUEST")
        return fail("INVALID_REQUEST", 400);
      if (code === "MEDIA_UNAVAILABLE") return fail(code, 404);
      if (code === "MEDIA_TOO_LARGE") return fail(code, 413);
      if (code === "WECHAT_SESSION_UNAVAILABLE") return fail("请先登录微信", 503, "/login#" + token);
      if (
        [
          "WECHAT_ACCESS_REQUIRED",
          "WECHAT_ACCOUNT_CHANGED",
          "RECIPIENT_NOT_FOUND",
          "RECIPIENT_REMARK_NOT_UNIQUE",
          "UI_SEND_FAILED",
        ].includes(code)
      )
        return fail(code, 409);
      return fail("SERVICE_REQUEST_FAILED", 500);
    }
  },
  error() {
    return fail("SERVICE_REQUEST_FAILED", 500);
  },
});

function shutdown() {
  void server.stop(true);
  closeAll();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
