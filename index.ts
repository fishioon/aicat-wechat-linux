import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { WechatContainer } from "./container";
import { DBProxyClient } from "./db-proxy";
import {
  accountIDFromDBDir,
  resolveKeysFromScan,
  saveKeyFileWithBackup,
  verifyCoreDatabases,
  type KeyFile,
} from "./key-store";
import { extractImageToDirectory } from "./media";
import { detectStorage, PUBLISH_BATCH_SIZE, WechatDBSource, type ContactRecord } from "./source";

type Person = { name: string; username: string; avatar: string };
type Presentation = { roomid: string; name: string; avatar: string; kind: string; members: Record<string, Person> };

type ChannelConfig = {
  image?: string;
  vncPort?: number | string;
  containerName?: string;
  accountId?: string;
};

type API = {
  stateDirectory: string;
  userInitiated: boolean;
  configuration: ChannelConfig;
  signal: AbortSignal;
  updateRooms(presentations: Presentation[]): Promise<unknown>;
  publish(messages: Record<string, unknown>[]): Promise<unknown>;
  status(phase: string, error?: string): void;
};

type State = { cursor: string; baseline: number };
const INITIAL_LOOKBACK_SEC = 5 * 24 * 3600;
const ROOM_BATCH_SIZE = 64;

const cleanText = (value: unknown) =>
  typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 256) : "";

function avatarURL(value: unknown): string {
  if (typeof value !== "string" || value.length > 4096) return "";
  try {
    const url = new URL(value);
    if (url.protocol === "http:" && (url.hostname === "qlogo.cn" || url.hostname.endsWith(".qlogo.cn"))) {
      url.protocol = "https:";
    }
    return url.protocol === "https:" && !url.username && !url.password ? url.href : "";
  } catch {
    return "";
  }
}

function toPresentation(contact: ContactRecord): Presentation {
  const kind = contact.roomid.endsWith("@chatroom") ? "group" : "direct";
  const avatar = avatarURL(contact.avatar_url);
  const members: Record<string, Person> = {};
  if (kind === "direct") {
    members[contact.roomid] = {
      name: cleanText(contact.nickname),
      username: cleanText(contact.wechat_id),
      avatar,
    };
  }
  return {
    roomid: contact.roomid,
    name: cleanText(contact.remark) || cleanText(contact.nickname),
    avatar,
    kind,
    members,
  };
}

function readExistingKeyFile(keyFilePath: string): KeyFile | null {
  if (!fs.existsSync(keyFilePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(keyFilePath, "utf8")) as KeyFile;
    if (!parsed?.wxid || !parsed?.dbDir || !parsed?.keys || Object.keys(parsed.keys).length === 0) return null;
    return parsed;
  } catch {
    return null;
  }
}

function parsePort(value: unknown): number | undefined {
  const text = String(value ?? "").trim();
  if (!text) return undefined;
  if (!/^\d{1,5}$/.test(text) || Number(text) < 1 || Number(text) > 65535) throw Error("INVALID_VNC_PORT");
  return Number(text);
}

export function createChannel(api: API) {
  const vncPort = parsePort(api.configuration.vncPort);
  const runtimeDir = path.join(api.stateDirectory, "runtime");
  const keyFilePath = path.join(api.stateDirectory, "wechat.key");

  const container = new WechatContainer({
    name: api.configuration.containerName,
    image: api.configuration.image,
    stateDirectory: runtimeDir,
    vncPort,
  });

  const proxy = new DBProxyClient(container.dbSocketPath, (hostPath) => container.containerHomePath(hostPath));
  const controller = new AbortController();
  const signal = AbortSignal.any([api.signal, controller.signal]);
  const presented = new Map<string, string>();

  let accountId = "";
  let cursorFile = "";
  let state: State;
  let source: WechatDBSource | null = null;
  let activeKeys: Record<string, string> = {};
  let sending = Promise.resolve();
  let polling: Promise<void> = Promise.resolve();

  function saveState(next: State) {
    const temporary = cursorFile + ".next";
    const fd = fs.openSync(temporary, "w", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(next));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, cursorFile);
    const dirFd = fs.openSync(api.stateDirectory, "r");
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
    state = next;
  }

  async function syncRooms(contacts: ContactRecord[]) {
    const changed: { presentation: Presentation; signature: string }[] = [];
    for (const contact of contacts) {
      const presentation = toPresentation(contact);
      const signature = JSON.stringify(presentation);
      if (presented.get(contact.roomid) !== signature) {
        changed.push({ presentation, signature });
      }
    }
    for (let i = 0; i < changed.length; i += ROOM_BATCH_SIZE) {
      const batch = changed.slice(i, i + ROOM_BATCH_SIZE);
      await api.updateRooms(batch.map(c => c.presentation));
      for (const c of batch) presented.set(c.presentation.roomid, c.signature);
    }
  }

  function currentSource() {
    if (!source) throw Error("WECHAT_SESSION_UNAVAILABLE");
    if (detectStorage(container.homeDirectory) !== source.dbDir) throw Error("WECHAT_ACCOUNT_CHANGED");
    return source;
  }

  async function step() {
    const cursor = BigInt(state.cursor);
    const result = await currentSource().pollUpdates(cursor, state.baseline);
    await syncRooms(result.contacts);

    for (let i = 0; i < result.messages.length; i += PUBLISH_BATCH_SIZE) {
      await api.publish(result.messages.slice(i, i + PUBLISH_BATCH_SIZE));
    }

    if (result.cursor !== cursor) {
      saveState({ ...state, cursor: String(result.cursor) });
    }
    return result.more;
  }

  async function loop() {
    let lastError: string | undefined;
    while (!signal.aborted) {
      let delay = 1000;
      try {
        const more = await step();
        if (lastError !== "") api.status("connected");
        lastError = "";
        if (more) continue;
      } catch (error) {
        if (signal.aborted) return;
        const code = error instanceof Error ? error.message : "WECHAT_READ_FAILED";
        if (code !== lastError) api.status("error", code);
        lastError = code;
        delay = code === "WECHAT_ACCOUNT_CHANGED" ? 30000 : 3000;
      }
      await sleep(delay, undefined, { signal }).catch(() => {});
    }
  }

  return {
    async open() {
      fs.mkdirSync(api.stateDirectory, { recursive: true, mode: 0o700 });
      await container.ensureStarted(signal);
      await proxy.waitReady(signal);

      const dbDir = detectStorage(container.homeDirectory);
      if (!dbDir) {
        throw Error(`微信尚未登录，请打开 ${container.vncUrl} 扫码登录后重试`);
      }
      const detectedAccount = accountIDFromDBDir(dbDir);
      if (!detectedAccount) {
        throw Error(`无法识别当前微信账号，请检查 ${container.vncUrl} 登录状态`);
      }

      let keyMaterial = readExistingKeyFile(keyFilePath);
      const keyMatches =
        keyMaterial &&
        keyMaterial.wxid === detectedAccount &&
        accountIDFromDBDir(keyMaterial.dbDir) === detectedAccount;

      if (!keyMatches) {
        const scan = await container.scanKeys(signal);
        const { keys, modes } = resolveKeysFromScan(dbDir, scan);
        const report = await verifyCoreDatabases(proxy, dbDir, keys, modes);
        if (!report.allOK) {
          throw Error(`密钥初始化校验失败，请确认微信已在 ${container.vncUrl} 完成登录`);
        }
        keyMaterial = { wxid: detectedAccount, dbDir, keys };
        saveKeyFileWithBackup(keyFilePath, keyMaterial);
      } else {
        keyMaterial = { ...keyMaterial!, dbDir };
      }

      accountId = keyMaterial.wxid;
      activeKeys = keyMaterial.keys;
      if (!api.userInitiated && api.configuration.accountId && accountId !== api.configuration.accountId) {
        throw Error("WECHAT_ACCOUNT_CHANGED");
      }

      source = new WechatDBSource(proxy, dbDir, accountId, activeKeys);
      cursorFile = path.join(api.stateDirectory, `cursor-${accountId}.json`);
      const { cursor, baseline } = fs.existsSync(cursorFile)
        ? JSON.parse(fs.readFileSync(cursorFile, "utf8"))
        : { cursor: "", baseline: Date.now() };
      if (!Number.isSafeInteger(baseline) || typeof cursor !== "string" || !/^\d{0,19}$/.test(cursor)) {
        throw Error("INVALID_SAVED_CURSOR");
      }
      if (cursor) {
        state = { cursor, baseline };
      } else {
        const start = (Math.floor(baseline / 1000) - INITIAL_LOOKBACK_SEC) * 1000;
        saveState({ cursor: String(start - 1), baseline });
      }

      api.status("connecting");
      polling = loop();
      return { values: { accountId } };
    },

    async send(event: any) {
      const data = event?.data;
      if (event?.type !== "org.aicat.message.send.requested.v1" || typeof data?.roomid !== "string" || !data.roomid) {
        throw Error("INVALID_SEND_REQUEST");
      }
      const run = sending.then(async () => {
        const searchTerm = await currentSource().resolveRecipient(data.roomid);
        if (data.msgtype === "file" && typeof data.file?.path === "string" && path.isAbsolute(data.file.path)) {
          fs.mkdirSync(container.outboxDirectory, { recursive: true, mode: 0o700 });
          const stage = fs.mkdtempSync(path.join(container.outboxDirectory, "aicat-"));
          try {
            const filename = path.basename(data.file.path);
            fs.copyFileSync(data.file.path, path.join(stage, filename), fs.constants.COPYFILE_EXCL);
            const containerPath = `/webox/state/shared/outbox/${path.basename(stage)}/${filename}`;
            await container.sendUI(searchTerm, [{ kind: "file", containerPath }], signal);
          } finally {
            fs.rmSync(stage, { recursive: true, force: true });
          }
          return;
        }
        if (
          data.msgtype === "text" &&
          typeof data.text?.content === "string" &&
          data.text.content.trim() &&
          Buffer.byteLength(data.text.content) <= 4000
        ) {
          await container.sendUI(searchTerm, [{ kind: "text", text: data.text.content }], signal);
          return;
        }
        throw Error("INVALID_SEND_REQUEST");
      });

      sending = run.then(
        () => {},
        () => {},
      );
      await run;
      return { chatId: data.roomid, channel: "wechat-linux", confirmation: "wechat_ui" };
    },

    async getMedia({ media_id, directory }: { media_id: string; directory: string }) {
      if (!source) throw Error("WECHAT_SESSION_UNAVAILABLE");
      let parsed: unknown;
      try {
        parsed = JSON.parse(media_id);
      } catch {
        throw Error("INVALID_MEDIA_ID");
      }
      if (!Array.isArray(parsed) || parsed.length !== 4) throw Error("INVALID_MEDIA_ID");
      const [roomid, localId, createTimeSec, md5sum] = parsed;
      if (
        typeof roomid !== "string" ||
        !roomid ||
        typeof localId !== "number" ||
        typeof createTimeSec !== "number"
      ) {
        throw Error("INVALID_MEDIA_ID");
      }
      const res = await extractImageToDirectory(
        proxy,
        source.dbDir,
        activeKeys,
        { roomid, localId, createTimeSec, md5sum: typeof md5sum === "string" ? md5sum : "" },
        directory,
      );
      if (!res) return null;
      return { path: res.path, md5sum: res.md5sum };
    },

    async close() {
      controller.abort();
      await polling.catch(() => {});
    },
  };
}
