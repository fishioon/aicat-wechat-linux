import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
import type { DBProxyClient, QueryParam } from "./db-proxy";
import { isMessageShard } from "./key-store";

export const PUBLISH_BATCH_SIZE = 500;
const PENDING_SERVER_ID_TIMEOUT_SEC = 60;

export type ContactRecord = {
  roomid: string;
  remark: string;
  nickname?: string;
  wechat_id?: string;
  avatar_url?: string;
};

const ENABLED_CONTACT = "delete_flag=0 AND remark LIKE 'webox.%'";

type MessageTable = { roomid: string; table: string };

type RawMessageRow = {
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

export function detectStorage(homeDir: string): string {
  const base = path.join(homeDir, "xwechat_files");
  if (!fs.existsSync(base)) return "";
  const candidates: { dir: string; mtimeMs: number }[] = [];
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dbDir = path.join(base, entry.name, "db_storage");
    if (!fs.existsSync(dbDir) || !fs.statSync(dbDir).isDirectory()) continue;
    candidates.push({ dir: dbDir, mtimeMs: latestDBMtime(dbDir) });
  }
  candidates.sort((a, b) => a.mtimeMs - b.mtimeMs);
  return candidates.length > 0 ? candidates[candidates.length - 1].dir : "";
}

function latestDBMtime(root: string): number {
  let latest = 0;
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".db")) {
        try {
          const m = fs.statSync(full).mtimeMs;
          if (m > latest) latest = m;
        } catch {}
      }
    }
  };
  try {
    walk(root);
  } catch {}
  return latest;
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

function safeFilename(name: string): string {
  const base = path.basename(name.trim()).replace(/[\x00-\x1f\x7f/\\]/g, "");
  return base && base !== "." && base !== ".." ? base : "";
}

function applyAppMessage(result: Record<string, unknown>, content: string, msgid: string): void {
  const appBlock = extractTag(content, "appmsg") || content;
  const referBlock = extractTag(appBlock, "refermsg");
  const title = cleanXML(extractTag(appBlock, "title"));
  const des = cleanXML(extractTag(appBlock, "des"));
  const url = cleanXML(extractTag(appBlock, "url"));
  const appType = Number.parseInt(cleanXML(extractTag(appBlock, "type")), 10) || 0;

  if (referBlock) {
    result.msgtype = "text";
    result.text = { content: title };
    const parent = cleanXML(extractTag(referBlock, "svrid"));
    if (parent && parent.length <= 256 && parent !== msgid) {
      result.reply_to = parent;
    }
    return;
  }

  if (appType === 8) {
    result.msgtype = "emotion";
    return;
  }

  if (appType === 6) {
    const filename = safeFilename(title);
    if (!filename) {
      result.msgtype = "link";
      return;
    }
    result.msgtype = "file";
    result.file = { filename, fileext: path.extname(filename).replace(/^\./, "") };
    return;
  }

  const finderBlock = extractTag(appBlock, "finderFeed");
  if (appType === 51 || finderBlock) {
    const feedType = Number.parseInt(cleanXML(extractTag(finderBlock, "feedType")), 10) || 0;
    const sphName = cleanXML(extractTag(finderBlock, "nickname"));
    const feedDesc = cleanXML(extractTag(finderBlock, "desc"));
    if (sphName || feedDesc || appType === 51) {
      result.msgtype = "sph_feed";
      result.sph_feed = { feed_type: feedType, sph_name: sphName || undefined, feed_desc: feedDesc || undefined };
      return;
    }
  }

  result.msgtype = "link";
  result.link = {
    title: title || undefined,
    description: des || undefined,
    link_url: url || undefined,
  };
}

function buildMessageEvent(
  row: RawMessageRow,
  roomid: string,
  from: string,
  wxid: string,
  baseline: number,
): Record<string, unknown> {
  const group = roomid.endsWith("@chatroom");
  const msgid = String(row.server_id);
  const localId = Number(row.local_id);
  const createSec = Number(row.create_time);
  const msgtime = createSec * 1000;
  const content = decompressField(row.message_content, row.WCDB_CT_message_content);
  const source = decompressField(row.source, row.WCDB_CT_source);
  const tolist = mentionedUsers(source, group);

  const result: Record<string, unknown> = {
    msgid,
    from,
    tolist,
    roomid,
    msgtime,
    msgtype: "unknown",
    room_type: group ? "group" : "direct",
    text: { content: "" },
  };

  switch (Number(row.local_type & 0xffffffffn)) {
    case 1:
      result.msgtype = "text";
      result.text = { content: stripGroupPrefix(content, group) };
      break;
    case 3: {
      const md5sum = extractAttr(content, "md5").toLowerCase();
      result.msgtype = "image";
      result.image = {
        ...(md5sum ? { md5sum } : {}),
        media_id: JSON.stringify([roomid, localId, createSec, md5sum]),
      };
      result.media_status = "metadata_only";
      break;
    }
    case 34:
      result.msgtype = "voice";
      result.voice = {};
      break;
    case 42:
      result.msgtype = "card";
      break;
    case 43:
      result.msgtype = "video";
      result.video = {};
      break;
    case 47:
      result.msgtype = "emotion";
      break;
    case 48:
      result.msgtype = "location";
      break;
    case 49:
      applyAppMessage(result, content, msgid);
      break;
    case 50:
      result.msgtype = "voip";
      break;
    case 10000:
      result.msgtype = "system";
      break;
    case 10002:
      result.msgtype = "revoke";
      break;
  }

  if (from === wxid) result.self = true;
  if (group) {
    result.mention_status = "parsed";
    result.mention_ids = tolist.filter((id) => id !== "notify@all");
  }
  if (!Number.isSafeInteger(msgtime) || msgtime < baseline) {
    result.historical = true;
  }
  return result;
}

export class WechatDBSource {
  readonly dbDir: string;
  readonly wxid: string;
  private readonly proxy: DBProxyClient;
  private readonly keys: Record<string, string>;
  constructor(proxy: DBProxyClient, dbDir: string, wxid: string, keys: Record<string, string>) {
    this.proxy = proxy;
    this.dbDir = dbDir;
    this.wxid = wxid;
    this.keys = { ...keys };
  }

  private query<T>(rel: string, sql: string, params: QueryParam[] = []): Promise<T[]> {
    const keyHex = this.keys[rel];
    if (!keyHex) throw Error(`MISSING_DB_KEY:${rel}`);
    return this.proxy.query<T>(path.join(this.dbDir, rel), keyHex, sql, params);
  }

  private queryOne<T>(rel: string, sql: string, params: QueryParam[] = []): Promise<T | null> {
    const keyHex = this.keys[rel];
    if (!keyHex) throw Error(`MISSING_DB_KEY:${rel}`);
    return this.proxy.queryOne<T>(path.join(this.dbDir, rel), keyHex, sql, params);
  }

  async enabledContacts(): Promise<ContactRecord[]> {
    const rows = await this.query<{
      username: string;
      remark: string | null;
      nick_name: string | null;
      alias: string | null;
      big_head_url: string | null;
      small_head_url: string | null;
    }>(
      "contact/contact.db",
      `SELECT username, remark, nick_name, alias, big_head_url, small_head_url FROM contact WHERE ${ENABLED_CONTACT} ORDER BY username`,
    );
    return rows.map((r) => ({
      roomid: r.username,
      remark: r.remark ?? "",
      nickname: r.nick_name?.trim() || undefined,
      wechat_id: r.alias?.trim() || undefined,
      avatar_url: r.big_head_url?.trim() || r.small_head_url?.trim() || undefined,
    }));
  }

  async resolveRecipient(roomid: string): Promise<string> {
    const row = await this.queryOne<{ remark: string }>(
      "contact/contact.db",
      `SELECT remark FROM contact WHERE ${ENABLED_CONTACT} AND username=? LIMIT 1`,
      [roomid],
    );
    if (!row) throw Error("RECIPIENT_NOT_FOUND");
    const searchTerm = row.remark.trim();
    const dup = await this.queryOne<{ username: string }>(
      "contact/contact.db",
      "SELECT username FROM contact WHERE delete_flag=0 AND username<>? AND (username=? OR nick_name=? OR remark=? OR alias=?) LIMIT 1",
      [roomid, searchTerm, searchTerm, searchTerm, searchTerm],
    );
    if (dup) throw Error("RECIPIENT_REMARK_NOT_UNIQUE");
    return searchTerm;
  }

  async pollUpdates(cursor: bigint, baseline: number, nowMs = Date.now()) {
    const nowSec = Math.floor(nowMs / 1000);
    const before = BigInt(nowSec * 1000);
    const contacts = await this.enabledContacts();
    if (!contacts.length) return { contacts, messages: [], cursor, more: false };
    const rooms = new Map(contacts.map(({ roomid }) => {
      const table = `Msg_${createHash("md5").update(roomid).digest("hex")}`;
      return [table, { table, roomid }];
    }));
    const pages: { rel: string; tables: MessageTable[] }[] = [];
    const positions: bigint[] = [];
    const range = "sort_seq > ?1 AND sort_seq < ?2";

    for (const file of fs.readdirSync(path.join(this.dbDir, "message")).filter(isMessageShard)) {
      const rel = `message/${file}`;
      const names = await this.query<{ name: string }>(
        rel, "SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'Msg_*'",
      );
      const tables = names.flatMap(({ name }) => rooms.get(name) ?? []);
      for (let i = 0; i < tables.length; i += PUBLISH_BATCH_SIZE) {
        const part = tables.slice(i, i + PUBLISH_BATCH_SIZE);
        const sql = part.map(({ table }) => `SELECT sort_seq FROM [${table}] WHERE ${range}`).join(" UNION ALL ");
        const seqs = await this.query<{ sort_seq: bigint }>(
          rel, `${sql} ORDER BY sort_seq LIMIT ${PUBLISH_BATCH_SIZE + 1}`, [cursor, before],
        );
        if (!seqs.length) continue;
        pages.push({ rel, tables: part });
        for (const row of seqs) positions.push(row.sort_seq);
      }
    }

    positions.sort((a, b) => Number(a - b));
    const overflow = positions[PUBLISH_BATCH_SIZE];
    let end = overflow ?? before;
    if (end === positions[0]) end += 1n;
    const rows: RawMessageRow[] = [];
    for (const { rel, tables } of pages) {
      const sql = tables.map(({ table }, i) => `
        SELECT ?${i + 3} AS roomid, m.local_id, m.server_id, m.sort_seq, m.local_type, m.create_time,
               m.real_sender_id, m.message_content, m.WCDB_CT_message_content, m.source,
               m.WCDB_CT_source, m.origin_source, n.user_name AS sender
          FROM [${table}] m LEFT JOIN Name2Id n ON n.rowid = m.real_sender_id
         WHERE ${range}`).join(" UNION ALL ");
      const batch = await this.query<RawMessageRow>(rel, sql, [cursor, end, ...tables.map(t => t.roomid)]);
      for (const row of batch) rows.push(row);
    }

    rows.sort((a, b) => Number(a.sort_seq - b.sort_seq) ||
      a.roomid.localeCompare(b.roomid) || Number(a.local_id - b.local_id));
    const pending = rows.find(row =>
      row.server_id <= 0n && nowSec - Number(row.create_time) < PENDING_SERVER_ID_TIMEOUT_SEC
    );
    const messages: Record<string, unknown>[] = [];
    let next = cursor;
    for (const row of rows) {
      if (pending && row.sort_seq >= pending.sort_seq) break;
      next = row.sort_seq;
      if (row.server_id <= 0n) continue;
      const from = row.origin_source === 1n ? this.wxid : row.sender || String(row.real_sender_id);
      messages.push(buildMessageEvent(row, row.roomid, from, this.wxid, baseline));
    }
    return { contacts, messages, cursor: next, more: !pending && next > cursor && overflow !== undefined };
  }
}
