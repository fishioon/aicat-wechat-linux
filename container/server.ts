import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { openAccount, session } from "./data";
import { ensureKeys } from "./key-init";
import { outgoingAttachment } from "./media";
import { browser, icon, websocket, type Viewer } from "./login";
import { closeAll } from "./wx-db-proxy";
import { openChatUI, sendUI } from "./wx-send";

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
const expectedUsername = process.env.WECHAT_USERNAME?.trim() || "";
const maxFile = 32 * 1024 * 1024;
const longPollMs = 30000;
const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const fail = (error: string, status = 400, url?: string) => json(url ? { error, url } : { error }, status);

let active: { token: Buffer; account: string } | undefined;
let ticket: { token: Buffer; expires: number; account?: string } | undefined;

function issuePageURL(account?: string): string {
  if (account || !ticket || ticket.account || Date.now() >= ticket.expires) {
    ticket = { token: Buffer.from(randomBytes(24).toString("hex")), expires: Date.now() + 120000, account };
  }
  return "/login#" + ticket.token.toString();
}

function secretEqual(a: string, b: Buffer): boolean {
  const buf = Buffer.from(a);
  return buf.length === b.length && timingSafeEqual(buf, b);
}

function findSessionAccount(auth: string): string | null {
  if (!auth.startsWith("Bearer ")) return null;
  const raw = auth.slice(7);
  return active && secretEqual(raw, active.token) ? active.account : null;
}

const maxPendingSends = 16;
let pendingSends = 0;
let uiQueue = Promise.resolve();
const pendingOpens = new Map<string, Promise<void>>();
const recentRequests = new Map<string, number>();

function enqueueUI<T>(task: () => Promise<T>): Promise<T> {
  const run = uiQueue.then(task);
  uiQueue = run.then(() => {}, () => {});
  return run;
}

function scheduleOpenChat(term: string): Promise<void> {
  let run = pendingOpens.get(term);
  if (!run) {
    run = enqueueUI(() => openChatUI(term).catch(() => {})).finally(() => {
      if (pendingOpens.get(term) === run) pendingOpens.delete(term);
    });
    pendingOpens.set(term, run);
  }
  return run;
}

function prewarmChats(acc: Awaited<ReturnType<typeof openAccount>>, messages: Record<string, unknown>[]) {
  const rooms = new Set<string>();
  for (const msg of messages) {
    const roomid = typeof msg.roomid === "string" ? msg.roomid : "";
    if (!roomid || msg.from === acc.account || msg.msgtype !== "image") continue;
    const mediaID = typeof (msg.image as { media_id?: unknown } | undefined)?.media_id === "string"
      ? (msg.image as { media_id: string }).media_id
      : "";
    if (!mediaID || mediaID.startsWith("emoticon.") || acc.hasImage(mediaID)) continue;
    rooms.add(roomid);
  }
  for (const roomid of rooms) {
    try {
      void scheduleOpenChat(acc.recipient(roomid));
    } catch {}
  }
}

function rememberRequest(id: string): boolean {
  const now = Date.now();
  for (const [k, ts] of recentRequests) {
    if (now - ts > 600000) recentRequests.delete(k);
  }
  if (recentRequests.has(id)) return false;
  recentRequests.set(id, now);
  return true;
}

const uploadsDir = path.join(state, "uploads");
const uploadedMedia = new Map<string, { account: string; file: string; dir: string; contentType: string; createdAt: number }>();

function cleanupUploads() {
  const now = Date.now();
  for (const [id, entry] of uploadedMedia) {
    if (now - entry.createdAt > 600000) {
      uploadedMedia.delete(id);
      fs.rmSync(entry.dir, { recursive: true, force: true });
    }
  }
}

function parseUploadFilename(disposition: string | null): string {
  if (disposition) {
    const match = /filename\*?=(?:UTF-8'')?"?([^";\r\n]+)"?/i.exec(disposition);
    if (match) {
      const candidate = path.basename(decodeURIComponent(match[1]).trim());
      if (candidate && !["", ".", ".."].includes(candidate) && !/[\\/\x00-\x1f]/.test(candidate)) {
        return candidate;
      }
    }
  }
  return "attachment.bin";
}

function requestAccount(request: Request) {
  const account = findSessionAccount(request.headers.get("authorization") ?? "");
  if (!account) throw Error("SERVICE_UNAUTHORIZED");
  return openAccount(account);
}

async function api(request: Request, url: URL) {
  const route = url.pathname.slice(4);

  if (request.method === "POST" && route === "connect") {
    const body = (await request.json().catch(() => ({}))) as { username?: string; password?: string };
    const username = typeof body.username === "string" ? body.username.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!username || (expectedUsername && username !== expectedUsername)) return fail("INVALID_REQUEST", 400);
    if (!secretEqual(password, tokenBuf)) return fail("SERVICE_UNAUTHORIZED", 401);
    const current = await session();
    if (!current) {
      active = undefined;
      return fail("请先登录微信", 503, issuePageURL());
    }
    if (ticket?.account !== current.account) ticket = undefined;
    if (active?.account !== current.account) active = undefined;
    const init = ensureKeys(current.account, current.dir);
    if (init.status === "initializing") {
      return fail("正在初始化微信数据库…", 503);
    }
    if (init.status === "failed") {
      return fail(init.error, 500);
    }
    const acc = await openAccount(current.account);
    const self = acc.selfInfo();
    const matched = expectedUsername
      ? username === expectedUsername
      : username === current.account || (self.alias !== "" && username === self.alias);
    if (!matched) return fail("WECHAT_ACCOUNT_CHANGED", 409);
    active ??= { token: Buffer.from(randomBytes(24).toString("hex")), account: current.account };
    return json({
      channel_id: "wechat",
      url: "/v1/desktop",
      username,
      name: "微信",
      token: active.token.toString(),
      icon,
      capabilities: ["rooms", "send", "media", "room_remarks"],
      account_id: current.account,
    });
  }

  if (request.method === "POST" && route === "desktop") {
    const account = await requestAccount(request);
    if (active?.account !== account.account) return fail("SERVICE_UNAUTHORIZED", 401);
    return json({ url: issuePageURL(account.account) });
  }

  if (request.method === "GET" && route === "messages") {
    const cursor = url.searchParams.get("cursor") ?? "";
    const deadline = Date.now() + longPollMs;
    while (true) {
      const acc = await requestAccount(request);
      const result = acc.poll(cursor);
      if (result.messages.length > 0 || result.cursor !== cursor || Date.now() >= deadline) {
        if (result.messages.length > 0) prewarmChats(acc, result.messages);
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
    const media = await acc.media(mediaID, request.signal, scheduleOpenChat);
    if ("filename" in media) {
      const name = encodeURIComponent(media.filename).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16));
      return new Response(media.data, {
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename*=UTF-8''${name}`,
          "Cache-Control": "no-store",
        },
      });
    }
    const { data, format, preview } = media;
    const name = (preview ? "image-preview." : "image.") + (format === "jpeg" ? "jpg" : format);
    return new Response(data, {
      headers: {
        "Content-Type": "image/" + format,
        "Content-Disposition": `attachment; filename="${name}"`,
        "Cache-Control": "no-store",
      },
    });
  }

  if (request.method === "POST" && route === "media") {
    const {account} = await requestAccount(request);
    cleanupUploads();
    const data = new Uint8Array(await request.arrayBuffer());
    if (data.byteLength === 0 || data.byteLength > maxFile) return fail("INVALID_REQUEST", 400);
    const filename = parseUploadFilename(request.headers.get("content-disposition"));
    const mediaID = "up_" + randomBytes(12).toString("hex");
    const dir = path.join(uploadsDir, mediaID);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = path.join(dir, filename);
    await Bun.write(target, data);
    uploadedMedia.set(mediaID, {
      account, file: target,
      dir,
      contentType: request.headers.get("content-type") ?? "application/octet-stream",
      createdAt: Date.now(),
    });
    return json({ media_id: mediaID });
  }

  if (request.method === "POST" && route === "messages") {
    if (pendingSends >= maxPendingSends) return fail("SEND_BUSY", 429);
    pendingSends++;
    const run = enqueueUI(() => sendMessage(request));
    const release = () => { pendingSends--; };
    run.then(release, release);
    return run;
  }

  return fail("NOT_FOUND", 404);
}

async function sendMessage(request: Request) {
  request.signal.throwIfAborted();
  const body = (await request.json()) as {
    request_id?: string;
    expected_remark?: string;
    roomid?: string;
    reply_to?: string;
    mention_ids?: string[];
    msgtype?: string;
    text?: { content?: string };
    file?: { media_id?: string };
    image?: { media_id?: string };
  };
  if (!body || typeof body.roomid !== "string" || !body.roomid || typeof body.request_id !== "string" || !body.request_id) {
    return fail("INVALID_REQUEST", 400);
  }
  if (body.reply_to || (Array.isArray(body.mention_ids) && body.mention_ids.length > 0)) {
    return fail("UNSUPPORTED_REPLY_OR_MENTION", 400);
  }
  const acc = await requestAccount(request);
  const requestKey=acc.account+"\0"+body.request_id;
  if (!rememberRequest(requestKey)) {
    return json({});
  }
  try {
    request.signal.throwIfAborted();
    if (body.msgtype === "text" && typeof body.text?.content === "string" && body.text.content.trim() && Buffer.byteLength(body.text.content) <= 4000) {
      await sendUI(acc.recipient(body.roomid, body.expected_remark), { kind: "text", text: body.text.content });
      return json({});
    }
    if (body.msgtype === "file" || body.msgtype === "image") {
      const mediaID = body.msgtype === "file" ? body.file?.media_id : body.image?.media_id;
      const uploaded = typeof mediaID === "string" ? uploadedMedia.get(mediaID) : undefined;
      if (!uploaded || uploaded.account !== acc.account || !fs.existsSync(uploaded.file)) {
        recentRequests.delete(requestKey);
        return fail("MEDIA_UNAVAILABLE", 400);
      }
      const bytes = await Bun.file(uploaded.file).arrayBuffer();
      const file = new File([bytes], path.basename(uploaded.file), { type: uploaded.contentType });
      const item = await outgoingAttachment(uploaded.file, file);
      request.signal.throwIfAborted();
      await sendUI(acc.recipient(body.roomid, body.expected_remark), item);
      uploadedMedia.delete(mediaID!);
      fs.rmSync(uploaded.dir, { recursive: true, force: true });
      return json({});
    }
    recentRequests.delete(requestKey);
    return fail("INVALID_REQUEST", 400);
  } catch (e) {
    recentRequests.delete(requestKey);
    throw e;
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
    try {
      if (!url.pathname.startsWith("/v1/")) {
        const issued = ticket;
        if (url.pathname === "/websockify" && issued?.account) {
          if (issued.expires <= Date.now() || (await session())?.account !== issued.account ||
              issued !== ticket || active?.account !== issued.account) return fail("SERVICE_UNAUTHORIZED", 403);
        }
        return browser(request, server, url, issued);
      }
      return await api(request, url);
    } catch (e) {
      const code = e instanceof Error ? e.message : "";
      if (code === "SERVICE_UNAUTHORIZED") return fail(code, 401);
      if (e instanceof SyntaxError || e instanceof TypeError || code === "INVALID_REQUEST")
        return fail("INVALID_REQUEST", 400);
      if (code === "MEDIA_UNAVAILABLE") return fail(code, 404);
      if (code === "MEDIA_TOO_LARGE") return fail(code, 413);
      if (code === "WECHAT_SESSION_UNAVAILABLE" || code === "WECHAT_ACCOUNT_CHANGED") {
        active = undefined;
        if (ticket?.account) ticket = undefined;
        return fail(code, code === "WECHAT_ACCOUNT_CHANGED" ? 409 : 401);
      }
      if (
        [
          "WECHAT_ACCESS_REQUIRED",
          "RECIPIENT_NOT_FOUND",
          "RECIPIENT_REMARK_MISSING",
          "RECIPIENT_REMARK_NOT_UNIQUE",
        ].includes(code)
      )
        return fail(code, 422);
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
