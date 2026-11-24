import fs from "node:fs";
import path from "node:path";

export type Config = { baseUrl: string; token: string; sharedMediaDirectory?: string };

export class WeboxError extends Error {}

export function endpoint(baseUrl: string, path: string) {
  let url: URL;
  try { url = new URL(baseUrl.trim()); } catch { throw new WeboxError("WEBOX_UNREACHABLE"); }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) throw new WeboxError("WEBOX_UNREACHABLE");
  return new URL(path, url.href.endsWith("/") ? url.href : url.href + "/");
}

async function request(config: Config, method: "GET" | "POST", route: string, body: unknown,
  signal: AbortSignal, timeout: number, redirect: RequestRedirect = "follow") {
  const timer = AbortSignal.timeout(timeout);
  let response: Response;
  try {
    response = await fetch(endpoint(config.baseUrl, route), {
      method,
      redirect,
      headers: {
        AuthorizationType: "ilink_bot_token",
        Authorization: "Bearer " + config.token,
        "X-WECHAT-UIN": "aicat",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([signal, timer]),
    });
  } catch (error) {
    if (error instanceof WeboxError) throw error;
    if (signal.aborted) throw error;
    throw new WeboxError("WEBOX_UNREACHABLE");
  }
  if (response.status === 401) throw new WeboxError("WEBOX_UNAUTHORIZED");
  return response;
}

export async function call(config: Config, method: "GET" | "POST", path: string, body: unknown, signal: AbortSignal, timeout: number) {
  const response = await request(config, method, path, body, signal, timeout);
  let value: any;
  try { value = await response.json(); } catch { throw new WeboxError("WEBOX_REQUEST_FAILED"); }
  if (value?.ret === -14) throw new WeboxError("WECHAT_SESSION_UNAVAILABLE");
  if (!response.ok || value?.ret !== 0) throw new WeboxError("WEBOX_REQUEST_FAILED");
  return value;
}

export async function accountID(config: Config, signal: AbortSignal) {
  const value = await call(config, "GET", "ilink/bot/userinfo", undefined, signal, 10000);
  if (typeof value.account_id !== "string" || !value.account_id.trim() || /[\r\n\0]/.test(value.account_id)) throw new WeboxError("WEBOX_REQUEST_FAILED");
  return value.account_id as string;
}
export async function sendImage(config: Config & { accountId: string },
  target: { msgid: string; roomid: string; tolist: unknown[] }, imagePath: string, signal: AbortSignal) {
  const { sharedMediaDirectory } = config;
  if (!sharedMediaDirectory || !path.isAbsolute(sharedMediaDirectory))
    throw new WeboxError("WEBOX_SHARED_MEDIA_UNAVAILABLE");
  if (target.roomid === "." || target.roomid === ".." || /[\x00-\x1f\x7f/\\]/.test(target.roomid))
    throw new WeboxError("INVALID_SEND_REQUEST");
  if (await accountID(config, signal) !== config.accountId) throw new WeboxError("WECHAT_ACCOUNT_CHANGED");
  let stage: string | undefined;
  try {
    let directory = fs.realpathSync(sharedMediaDirectory);
    for (const segment of ["rooms", target.roomid, "outbox"]) {
      directory = path.join(directory, segment);
      try { fs.mkdirSync(directory, { mode: 0o700 }); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      if (!fs.lstatSync(directory).isDirectory()) throw Error("INVALID_SHARED_MEDIA_DIRECTORY");
    }
    stage = fs.mkdtempSync(path.join(directory, "aicat-"));
    const filename = path.basename(imagePath);
    fs.copyFileSync(imagePath, path.join(stage, filename), fs.constants.COPYFILE_EXCL);
    const response = await call(config, "POST", "ilink/bot/sendmessage", {
      msgs: [{
        ...target, msgtype: "image",
        image: { sdkfileid: ["outbox", path.basename(stage), filename].join("/") },
      }],
    }, signal, 18000);
    if (response.client_msg_id !== target.msgid) throw new WeboxError("WEBOX_REQUEST_FAILED");
  } catch (error) {
    if (error instanceof WeboxError) throw error;
    throw new WeboxError("WEBOX_SHARED_MEDIA_UNAVAILABLE");
  } finally {
    if (stage) {
      try { fs.rmSync(stage, { recursive: true, force: true }); } catch { console.error("WEBOX_OUTBOX_CLEANUP_FAILED"); }
    }
  }
}

export function inboxFilename(fileID: unknown) {
  if (typeof fileID !== "string" || !fileID.startsWith("inbox/")) return "";
  const filename = fileID.slice("inbox/".length);
  return filename && !filename.startsWith(".") && !/[\x00-\x1f\x7f/\\]/.test(filename) ? filename : "";
}

export async function getImage(config: Config & { accountId: string }, mediaID: string, directory: string, signal: AbortSignal) {
  let value: unknown;
  try { value = JSON.parse(mediaID); } catch { throw new WeboxError("INVALID_MEDIA_ID"); }
  if (!Array.isArray(value) || value.length !== 3) throw new WeboxError("INVALID_MEDIA_ID");
  const [roomid, sdkfileid, md5sum] = value;
  const filename = inboxFilename(sdkfileid);
  if (typeof roomid !== "string" || !roomid || !filename || typeof md5sum !== "string" || !/^[a-f0-9]{32}$/.test(md5sum))
    throw new WeboxError("INVALID_MEDIA_ID");
  const query = new URLSearchParams({ roomid, sdkfileid, account_id: config.accountId });
  const response = await request(config, "GET", "ilink/bot/media?" + query, undefined, signal, 4500, "error");
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  if (response.status === 409) {
    const body = await response.json().catch(() => null);
    throw new WeboxError(body?.ret === -14 ? "WECHAT_SESSION_UNAVAILABLE" : "WECHAT_ACCOUNT_CHANGED");
  }
  const size = Number(response.headers.get("Content-Length"));
  if (!response.ok || !Number.isSafeInteger(size) || size <= 0 || size > (10 << 20)) {
    await response.body?.cancel();
    throw new WeboxError("WEBOX_REQUEST_FAILED");
  }
  const destination = path.join(directory, filename);
  if ((await Bun.write(destination, response, { createPath: false })) !== size) throw new WeboxError("WEBOX_REQUEST_FAILED");
  fs.chmodSync(destination, 0o600);
  return { path: filename, md5sum };
}
