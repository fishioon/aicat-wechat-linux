import path from "node:path";
import zlib from "node:zlib";

export type RawContactRow = {
  username: string;
  remark: string | null;
  nick_name: string | null;
  alias: string | null;
  big_head_url: string | null;
  small_head_url: string | null;
};

export type RawMessageRow = {
  roomid: string;
  sort_seq: bigint;
  sender: string | null;
  local_id: bigint;
  server_id: bigint;
  local_type: bigint;
  create_time: bigint;
  real_sender_id: bigint;
  message_content: Buffer | string | null;
  WCDB_CT_message_content: bigint | null;
  source: Buffer | string | null;
  WCDB_CT_source: bigint | null;
  origin_source: bigint;
};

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

export function toRoom(row: RawContactRow) {
  const kind = row.username.endsWith("@chatroom") ? "group" : "direct";
  const avatar = avatarURL(row.big_head_url?.trim() || row.small_head_url?.trim() || "");
  const remark = cleanText(row.remark);
  const name = remark || cleanText(row.nick_name) || row.username;
  const members =
    kind === "direct"
      ? [
          {
            id: row.username,
            ...(cleanText(row.nick_name) ? { name: cleanText(row.nick_name) } : {}),
            ...(remark ? { remark } : {}),
            ...(avatar ? { avatar } : {}),
          },
        ]
      : [];
  return {
    id: row.username,
    type: kind,
    name,
    ...(avatar ? { avatar } : {}),
    members,
  };
}

function decompressField(value: Buffer | string | null, contentType: bigint | null): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (value.length === 0) return "";
  if (contentType === 4n) {
    try {
      const out = (zlib as unknown as { zstdDecompressSync: (b: Buffer) => Buffer }).zstdDecompressSync(value);
      return out.toString("utf8");
    } catch {}
  }
  return value.toString("utf8");
}

function cleanXML(value: string): string {
  let s = value.trim();
  if (s.startsWith("<![CDATA[") && s.endsWith("]]>")) {
    s = s.slice(9, -3);
  }
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

function extractTag(doc: string, tag: string): string {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const start = doc.indexOf(open);
  if (start < 0) return "";
  const rest = doc.slice(start + open.length);
  const end = rest.indexOf(close);
  return end < 0 ? "" : rest.slice(0, end).trim();
}

function extractAttr(doc: string, attr: string): string {
  const re = new RegExp(`\\b${attr}\\s*=\\s*["']([^"']+)["']`, "i");
  const m = re.exec(doc);
  return m ? cleanXML(m[1]) : "";
}

function stripGroupPrefix(content: string, group: boolean): string {
  if (!group) return content;
  const idx = content.indexOf(":\n");
  return idx >= 0 ? content.slice(idx + 2) : content;
}

function mentionedUsers(source: string, group: boolean): string[] {
  if (!group) return [];
  const raw = cleanXML(extractTag(source, "atuserlist"));
  if (!raw) return [];
  const seen = new Set<string>();
  const users: string[] = [];
  for (const part of raw.split(",")) {
    const u = part.trim();
    if (!u || seen.has(u)) continue;
    seen.add(u);
    users.push(u);
  }
  return users;
}

function appMessage(content: string, localType: bigint) {
  const appBlock = /<appmsg\b[^>]*>([\s\S]*?)<\/appmsg>/.exec(content)?.[1] ?? content;
  const title = cleanXML(extractTag(appBlock, "title"));
  const appType = Number(cleanXML(extractTag(appBlock, "type"))) || Number(localType >> 32n);
  return { appBlock, title, appType };
}

function fileInfo({ appBlock, title, appType }: ReturnType<typeof appMessage>) {
  const attachment = extractTag(appBlock, "appattach");
  const length = Number(cleanXML(extractTag(attachment, "totallen")));
  const filesize = Number.isSafeInteger(length) && length > 0 ? length : undefined;
  const md5 = cleanXML(extractTag(appBlock, "md5") || extractTag(attachment, "filemd5")).toLowerCase();
  const replaces = cleanXML(extractTag(attachment, "overwrite_newmsgid"));
  const fileext = path.extname(title).slice(1);
  const untypedFile = !appType && filesize && fileext && !cleanXML(extractTag(appBlock, "url")) &&
    cleanXML(extractTag(attachment, "fileext")).toLowerCase() === fileext.toLowerCase();
  if (appType !== 6 && appType !== 74 && !untypedFile) return;
  if (!title || title === "." || title === ".." || /[\\/\x00-\x1f\x7f]/.test(title) || Buffer.byteLength(title) > 255) return;
  return { filename: title, fileext, filesize, replaces, md5: /^[a-f0-9]{32}$/.test(md5) ? md5 : "" };
}

export type AppRow = Pick<RawMessageRow, "server_id" | "message_content" | "WCDB_CT_message_content" | "local_type">;

function mediaID(row: RawMessageRow) {
  const ref = { v: 2, roomid: row.roomid, msgid: String(row.server_id), local: String(row.local_id), time: String(row.create_time) };
  return Buffer.from(JSON.stringify(ref)).toString("base64url");
}

export function parseMediaID(id: string) {
  if (!/^[A-Za-z0-9_-]{1,4096}$/.test(id)) throw Error("INVALID_REQUEST");
  try {
    const { v, roomid, msgid, local, time } = JSON.parse(Buffer.from(id, "base64url").toString());
    const valid = (s: unknown): s is string => typeof s === "string" && /^[1-9][0-9]{0,18}$/.test(s) && BigInt(s) <= 9223372036854775807n;
    if (v === 2 && typeof roomid === "string" && roomid && valid(msgid) && valid(local) && valid(time)) {
      return { roomid, msgid, local, time };
    }
  } catch {}
  throw Error("INVALID_REQUEST");
}

export function imageHash(row: AppRow) {
  const content = decompressField(row.message_content, row.WCDB_CT_message_content);
  return extractAttr(content, "md5").toLowerCase().match(/^[a-f0-9]{32}$/)?.[0] ?? "";
}

export function decodeFile(row: AppRow) {
  const content = decompressField(row.message_content, row.WCDB_CT_message_content);
  const app = appMessage(content, row.local_type);
  if (extractTag(app.appBlock, "refermsg")) return;
  return fileInfo(app);
}

function emoticonHash(content: string, localType: bigint) {
  const type = Number(localType & 0xffffffffn);
  if (type === 47) return extractAttr(content, "md5").toLowerCase().match(/^[a-f0-9]{32}$/)?.[0];
  const { appBlock, appType } = appMessage(content, localType);
  if (type !== 49 || appType !== 8 || extractTag(appBlock, "refermsg")) return;
  const attachment = extractTag(appBlock, "appattach");
  return [extractTag(attachment, "emoticonmd5"), extractTag(appBlock, "md5")]
    .map((value) => cleanXML(value).toLowerCase()).find((value) => /^[a-f0-9]{32}$/.test(value));
}

export function decodeEmoticon(row: AppRow) {
  return emoticonHash(decompressField(row.message_content, row.WCDB_CT_message_content), row.local_type);
}

function applyEmoticon(result: Record<string, unknown>, content: string, row: RawMessageRow) {
  if (!emoticonHash(content, row.local_type)) {
    result.msgtype = "emotion";
    result.emotion = {};
    return;
  }
  result.msgtype = "image";
  result.image = { media_id: mediaID(row) };
}

function applyAppMessage(result: Record<string, unknown>, content: string, row: RawMessageRow): void {
  const app = appMessage(content, row.local_type);
  const { appBlock, title, appType } = app;
  const referBlock = extractTag(appBlock, "refermsg");
  const des = cleanXML(extractTag(appBlock, "des"));
  const url = cleanXML(extractTag(appBlock, "url"));

  if (referBlock) {
    result.msgtype = "text";
    result.text = { content: title };
    const parent = cleanXML(extractTag(referBlock, "svrid"));
    if (parent && parent.length <= 256 && parent !== result.msgid) {
      result.reply_to = parent;
    }
    return;
  }

  if (appType === 8) {
    applyEmoticon(result, content, row);
    return;
  }

  const file = fileInfo(app);
  if (file) {
    result.msgtype = "file";
    result.file = { media_id: mediaID(row), filename: file.filename, fileext: file.fileext, filesize: file.filesize };
    return;
  }

  const finderBlock = extractTag(appBlock, "finderFeed");
  if (appType === 51 || finderBlock) {
    const feedType = Number.parseInt(cleanXML(extractTag(finderBlock, "feedType")), 10) || 0;
    const sphName = cleanXML(extractTag(finderBlock, "nickname"));
    const feedDesc = cleanXML(extractTag(finderBlock, "desc"));
    if (sphName || feedDesc || appType === 51) {
      result.msgtype = "sphfeed";
      result.sphfeed = { feed_type: feedType, sph_name: sphName || undefined, feed_desc: feedDesc || undefined };
      return;
    }
  }

  if (appType === 33 || appType === 36) {
    const weapp = extractTag(appBlock, "weappinfo");
    result.msgtype = "weapp";
    result.weapp = {
      title: title || undefined,
      description: des || undefined,
      username: cleanXML(extractTag(weapp, "username")) || undefined,
      displayname: cleanXML(extractTag(appBlock, "sourcedisplayname")) || undefined,
    };
    return;
  }

  result.msgtype = "link";
  result.link = {
    title: title || undefined,
    description: des || undefined,
    link_url: url || undefined,
  };
}

export function decodeMessage(row: RawMessageRow, account: string): Record<string, unknown> {
  const roomid = row.roomid;
  const group = roomid.endsWith("@chatroom");
  const from = row.origin_source === 1n ? account : row.sender || undefined;
  const msgid = String(row.server_id);
  const createSec = Number(row.create_time);
  const msgtime = createSec * 1000;
  const content = decompressField(row.message_content, row.WCDB_CT_message_content);
  const source = decompressField(row.source, row.WCDB_CT_source);
  const mentions = mentionedUsers(source, group).filter((id) => id !== "notify@all");
  const localType = Number(row.local_type & 0xffffffffn);

  const result: Record<string, unknown> = {
    msgid,
    roomid,
    ...(from ? { from } : {}),
    msgtime,
    msgtype: "unknown",
  };
  if (mentions.length) {
    result.mention_ids = mentions;
  }

  switch (localType) {
    case 1:
      result.msgtype = "text";
      result.text = { content: stripGroupPrefix(content, group) };
      break;
    case 3: {
      result.msgtype = "image";
      result.image = { media_id: mediaID(row) };
      break;
    }
    case 34:
      result.msgtype = "voice";
      result.voice = {};
      break;
    case 42:
      result.msgtype = "card";
      result.card = {
        userid: extractAttr(content, "username") || "",
        ...(extractAttr(content, "nickname") ? { corpname: extractAttr(content, "nickname") } : {}),
      };
      break;
    case 43:
      result.msgtype = "video";
      result.video = {};
      break;
    case 47:
      applyEmoticon(result, content, row);
      break;
    case 48:
      result.msgtype = "location";
      result.location = {
        latitude: Number(extractAttr(content, "x")) || 0,
        longitude: Number(extractAttr(content, "y")) || 0,
        title: extractAttr(content, "poiname") || undefined,
        address: extractAttr(content, "label") || undefined,
      };
      break;
    case 49:
      applyAppMessage(result, content, row);
      break;
    case 50:
      result.msgtype = "voip";
      result.voip = {};
      break;
    case 10000:
      result.msgtype = "system";
      result.system = {};
      break;
    case 10002:
      result.msgtype = "revoke";
      result.revoke = { pre_msgid: cleanXML(extractTag(content, "newmsgid")) || "" };
      break;
    default:
      result.msgtype = "unknown";
      result.unknown = { msgtype: String(localType) };
      break;
  }

  return result;
}
