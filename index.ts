import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { accountID, call, getImage, inboxFilename, sendFile, WeboxError, type Config } from "./webox";

type Person = { name: string; username: string; avatar: string };
type Presentation = { roomid: string; name: string; avatar: string; kind: string; members: Record<string, Person> };

type API = {
  stateDirectory: string;
  userInitiated: boolean;
  configuration: Config & { accountId?: string };
  signal: AbortSignal;
  updateRooms(presentations: Presentation[]): Promise<unknown>;
  publish(messages: Record<string, unknown>[]): Promise<unknown>;
  status(phase: string, error?: string): void;
};

type State = { version: 1; accountId: string; cursor: string; baseline: number };
type Presented = { signature: string; checked: number };

const REFRESH = 5 * 60 * 1000;

const text = (value: unknown) => typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 256) : "";

function avatarURL(value: unknown) {
  if (typeof value !== "string" || value.length > 4096) return "";
  try {
    const url = new URL(value);
    if (url.protocol === "http:" && (url.hostname === "qlogo.cn" || url.hostname.endsWith(".qlogo.cn"))) url.protocol = "https:";
    return url.protocol === "https:" && !url.username && !url.password ? url.href : "";
  } catch { return ""; }
}

function convert(message: any, accountId: string, baseline: number) {
  const roomid = message.roomid;
  const group = roomid.endsWith("@chatroom");
  const tolist: string[] = Array.isArray(message.tolist) ? message.tolist.filter((id: unknown) => typeof id === "string" && id) : [];
  const result: Record<string, unknown> = {
    msgid: message.msgid,
    from: message.from,
    tolist,
    roomid,
    msgtime: message.msgtime,
    msgtype: message.msgtype,
    room_type: group ? "group" : "direct",
    text: { content: "" },
  };
  if (message.msgtype === "text") result.text = { content: String(message.text?.content ?? "") };
  else if (message.msgtype === "reply") {
    result.msgtype = "text";
    result.text = { content: String(message.reply?.title ?? "") };
    const parent = message.reply?.parent?.msgid;
    if (typeof parent === "string" && parent && parent.length <= 256 && parent !== message.msgid) result.reply_to = parent;
  } else for (const key of ["image", "voice", "file", "link"]) if (message[key]) result[key] = message[key];
  if (message.msgtype === "image" && inboxFilename(message.image?.sdkfileid)) {
    const { sdkfileid, md5sum } = message.image;
    const digest = typeof md5sum === "string" && /^[a-f0-9]{32}$/i.test(md5sum)
      ? md5sum.toLowerCase()
      : createHash("md5").update(sdkfileid).digest("hex");
    result.image = { ...message.image, media_id: JSON.stringify([roomid, sdkfileid, digest]) };
    result.media_status = "metadata_only";
  }
  if (message.from === accountId) result.self = true;
  if (group) {
    result.mention_status = "parsed";
    result.mention_ids = tolist.filter((id) => id !== "notify@all");
  }
  if (!Number.isSafeInteger(message.msgtime) || message.msgtime < baseline) result.historical = true;
  return result;
}

export function createChannel(api: API) {
  const config = {
    ...api.configuration,
    baseUrl: api.configuration.baseUrl?.trim(),
    token: api.configuration.token?.trim(),
    accountId: "",
  };
  const controller = new AbortController();
  const signal = AbortSignal.any([api.signal, controller.signal]);
  let file: string;
  const presented = new Map<string, Presented>();
  let state: State;
  let verified = false;
  let sending = Promise.resolve();
  let polling: Promise<void> = Promise.resolve();

  function save(next: State) {
    const temporary = file + ".next", fd = fs.openSync(temporary, "w", 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(next)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
    const directory = fs.openSync(api.stateDirectory, "r");
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    state = next;
  }

  async function checkContact(roomid: string) {
    const known = presented.get(roomid);
    const value = await call(config, "GET", "ilink/bot/contacts?roomid=" + encodeURIComponent(roomid), undefined, signal, 10000);
    const contacts: unknown = value.contacts;
    const contact = Array.isArray(contacts) ? contacts.find((item: unknown): item is Record<string, unknown> =>
      typeof item === "object" && item !== null && "roomid" in item && item.roomid === roomid) : undefined;
    const name = text(contact?.remark) || text(contact?.nickname);
    const kind = roomid.endsWith("@chatroom") ? "group" : "direct";
    const avatar = avatarURL(contact?.avatar_url);
    const members: Record<string, Person> = {};
    if (contact && kind === "direct") members[roomid] = { name: text(contact.nickname), username: text(contact.wechat_id), avatar };
    const presentation = { roomid, name, avatar, kind, members };
    const signature = JSON.stringify(presentation);
    if (known?.signature !== signature) {
      return { presentation, signature };
    }
    presented.set(roomid, { signature, checked: Date.now() });
  }

  async function refreshContacts(roomids: Iterable<string>) {
    const now = Date.now();
    const stale = Array.from(new Set(roomids)).filter(roomid => {
      const previous = presented.get(roomid);
      return !previous || now - previous.checked >= REFRESH;
    });
    for (let start = 0; start < stale.length; start += 64) {
      const rooms = stale.slice(start, start + 64);
      const changed = [];
      let failure: PromiseRejectedResult | undefined;
      for (let i = 0; i < rooms.length && !failure; i += 4) {
        const results = await Promise.allSettled(rooms.slice(i, i + 4).map(checkContact));
        for (const result of results) {
          if (result.status === "rejected") failure ??= result;
          else if (result.value) changed.push(result.value);
        }
      }
      if (changed.length) {
        await api.updateRooms(changed.map(item => item.presentation));
        const checked = Date.now();
        for (const { presentation, signature } of changed) {
          presented.set(presentation.roomid, { signature, checked });
        }
      }
      if (failure) throw failure.reason;
    }
  }

  async function step() {
    if (!verified) {
      if (await accountID(config, signal) !== config.accountId) throw new WeboxError("WECHAT_ACCOUNT_CHANGED");
      verified = true;
    }
    const value = await call(config, "POST", "ilink/bot/getupdates", { cursor: state.cursor }, signal, 60000);
    api.status("connected");
    const messages: any[] = Array.isArray(value.messages) ? value.messages : [];
    const rooms = new Set<string>();
    const batch = [];
    for (const message of messages) {
      if (typeof message?.msgid !== "string" || !message.msgid || typeof message.roomid !== "string" || !message.roomid) continue;
      rooms.add(message.roomid);
      batch.push(convert(message, config.accountId, state.baseline));
    }
    await refreshContacts(rooms);
    for (let i = 0; i < batch.length; i += 500) await api.publish(batch.slice(i, i + 500));
    await refreshContacts(presented.keys());
    const advanced = typeof value.cursor === "string" && Boolean(value.cursor) && value.cursor !== state.cursor;
    if (advanced) save({ ...state, cursor: value.cursor });
    return advanced && messages.length > 0;
  }

  async function loop() {
    while (!signal.aborted) {
      let delay = 0;
      try {
        if (!(await step())) delay = 200;
      } catch (error) {
        if (signal.aborted) return;
        const code = error instanceof WeboxError ? error.message : "WEBOX_REQUEST_FAILED";
        if (code === "WECHAT_SESSION_UNAVAILABLE" || code === "WEBOX_UNREACHABLE") verified = false;
        api.status("error", code);
        delay = code === "WEBOX_UNAUTHORIZED" || code === "WECHAT_ACCOUNT_CHANGED" ? 30000 : 5000;
      }
      if (delay) await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
      });
    }
  }

  return {
    async open() {
      if (!config.baseUrl || !config.token) throw Error("请先填写并保存 Webox 地址和 Token");
      try {
        config.accountId = await accountID(config, signal);
      } catch (error) {
        if (!(error instanceof WeboxError)) throw error;
        const reasons: Record<string, string> = {
          WEBOX_UNREACHABLE: "无法连接 Webox，请检查地址和容器状态",
          WEBOX_UNAUTHORIZED: "Webox Token 无效，请检查后重试",
          WECHAT_SESSION_UNAVAILABLE: "微信未登录，请先在 Webox 的 noVNC 页面登录",
          WEBOX_REQUEST_FAILED: "Webox 未返回当前微信账号",
        };
        throw Error(reasons[error.message] ?? error.message);
      }
      if (!api.userInitiated && config.accountId !== api.configuration.accountId) {
        throw new WeboxError("WECHAT_ACCOUNT_CHANGED");
      }
      file = path.join(api.stateDirectory, "cursor-" + createHash("sha256").update(config.accountId).digest("hex") + ".json");
      fs.mkdirSync(api.stateDirectory, { recursive: true, mode: 0o700 });
      if (fs.existsSync(file)) {
        const value = JSON.parse(fs.readFileSync(file, "utf8"));
        if (value?.version !== 1 || value.accountId !== config.accountId || typeof value.cursor !== "string" || !Number.isSafeInteger(value.baseline)) throw Error("INVALID_SAVED_CURSOR");
        state = value;
      } else save({ version: 1, accountId: config.accountId, cursor: "", baseline: Date.now() });
      verified = true;
      polling = loop();
      return { values: { accountId: config.accountId } };
    },
    async send(event: any) {
      const data = event?.data;
      if (event?.type !== "org.aicat.message.send.requested.v1" || typeof data?.roomid !== "string" || !data.roomid)
        throw Error("INVALID_SEND_REQUEST");
      const target = { msgid: typeof event.id === "string" ? event.id : "", roomid: data.roomid, tolist: [] };
      const run = sending.then(() => {
        if (data.msgtype === "file" && typeof data.file?.path === "string" && path.isAbsolute(data.file.path)) {
          return sendFile(config, target, data.file.path, signal);
        }
        if (data.msgtype === "text" && typeof data.text?.content === "string" && data.text.content.trim() && Buffer.byteLength(data.text.content) <= 4000) {
          return call(config, "POST", "ilink/bot/sendmessage", {
            msgs: [{ ...target, msgtype: "text", text: { content: data.text.content } }],
          }, signal, 28000);
        }
        throw new WeboxError("INVALID_SEND_REQUEST");
      });
      sending = run.then(() => {}, () => {});
      try {
        await run;
        return { chatId: data.roomid, channel: "wechat-linux", confirmation: "webox_ui" };
      } catch (error) {
        throw Error(error instanceof WeboxError ? error.message : "WEBOX_REQUEST_FAILED");
      }
    },
    getMedia({ media_id, directory }: { media_id: string; directory: string }) {
      return getImage(config, media_id, directory, signal);
    },
    async close() {
      controller.abort();
      await polling.catch(() => {});
    },
  };
}
