import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { decodeMessage, toRoom, type RawContactRow, type RawMessageRow } from "./decode";
import { fetchImage, mediaScope, resourceMD5 } from "./media";
import { readRows } from "./wx-db-proxy";
import { checkMainWindow } from "./wx-send";

const PAGE_LIMIT = 200;
const INITIAL_LOOKBACK_SEC = 5 * 24 * 3600;
const PENDING_SERVER_ID_TIMEOUT_SEC = 60;
const DEFAULT_GROUP_REMARK_PATTERN = "^ai\\.";

export function compileGroupRemarkPattern(raw = process.env.WECHAT_GROUP_REMARK_PATTERN): RegExp | null {
  if (raw === undefined) return new RegExp(DEFAULT_GROUP_REMARK_PATTERN);
  const pattern = raw.trim();
  if (!pattern) return null;
  if (pattern.length > 256 || /[\0\r\n]/.test(pattern)) throw Error("INVALID_GROUP_REMARK_PATTERN");
  try {
    return new RegExp(pattern);
  } catch {
    throw Error("INVALID_GROUP_REMARK_PATTERN");
  }
}

const groupRemarkPattern = compileGroupRemarkPattern();

function isMessageShard(name: string): boolean {
  return /^message_\d+\.db$/.test(name);
}

function accountIDFromDBDir(dbDir: string): string {
  const raw = path.basename(path.dirname(dbDir));
  if (raw.startsWith("wxid_")) {
    const parts = raw.slice("wxid_".length).split("_");
    return "wxid_" + parts[0];
  }
  const idx = raw.lastIndexOf("_");
  if (idx > 0) {
    const suffix = raw.slice(idx + 1);
    if (/^[0-9a-f]{4}$/i.test(suffix)) return raw.slice(0, idx);
  }
  return raw;
}

function detectStorage(homeDir: string): string {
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

const state = process.env.WEBOX_STATE_DIR!;
const home = process.env.WEBOX_HOME || process.env.HOME!;
const contactFile = "contact/contact.db";

export async function session() {
  const dir = detectStorage(home);
  if (!dir || !(await checkMainWindow())) return null;
  const account = accountIDFromDBDir(dir);
  if (!/^[a-zA-Z0-9_.@-]{1,128}$/.test(account)) throw Error("WECHAT_ACCOUNT_CHANGED");
  return { account, dir };
}

export async function openAccount(expected: string | null) {
  const current = await session();
  if (!current) throw Error("WECHAT_SESSION_UNAVAILABLE");
  const { dir, account } = current;
  if (expected && expected !== account) throw Error("WECHAT_ACCOUNT_CHANGED");
  let keys: Record<string, string>;
  try {
    const access = JSON.parse(fs.readFileSync(path.join(state, "wechat.key"), "utf8"));
    if (access.wxid !== account || accountIDFromDBDir(access.dbDir) !== account || !access.keys?.[contactFile]) {
      throw Error();
    }
    keys = access.keys;
  } catch {
    throw Error("WECHAT_ACCESS_REQUIRED");
  }

  function query<T>(rel: string, sql: string, params: unknown[] = []) {
    if (!Object.hasOwn(keys, rel) || typeof keys[rel] !== "string") throw Error("WECHAT_ACCESS_REQUIRED");
    return readRows<T>(path.join(dir, rel), keys[rel], sql, params);
  }

  function enabledContacts() {
    return query<RawContactRow>(
      contactFile,
      "SELECT username, remark, nick_name, alias, big_head_url, small_head_url FROM contact WHERE delete_flag=0 ORDER BY username",
    );
  }

  function room(roomid: string) {
    if (!roomid || roomid.length > 256 || roomid.includes("\0")) throw Error("INVALID_REQUEST");
    const row = query<RawContactRow>(
      contactFile,
      "SELECT username, remark, nick_name, alias, big_head_url, small_head_url FROM contact WHERE delete_flag=0 AND username=? LIMIT 1",
      [roomid],
    )[0];
    if (!row) return null;
    return toRoom(row);
  }

  function recipient(roomid: string) {
    if (!roomid || roomid.length > 256 || roomid.includes("\0")) throw Error("INVALID_REQUEST");
    const row = query<{ remark: string | null; nick_name: string | null; alias: string | null }>(
      contactFile,
      "SELECT remark, nick_name, alias FROM contact WHERE delete_flag=0 AND username=?1 LIMIT 1",
      [roomid],
    )[0];
    if (!row) throw Error("RECIPIENT_NOT_FOUND");
    const remark = row.remark?.trim() || "";
    const nickName = row.nick_name?.trim() || "";
    const alias = row.alias?.trim() || "";
    const searchableAlias = alias && !alias.startsWith("wxid_") ? alias : "";
    if (roomid.endsWith("@chatroom")) {
      if (groupRemarkPattern) {
        if (!remark || !groupRemarkPattern.test(remark)) throw Error("RECIPIENT_REMARK_MISSING");
        if (
          query(
            contactFile,
            "SELECT username FROM contact WHERE delete_flag=0 AND username<>?1 AND (username=?2 OR nick_name=?2 OR remark=?2 OR alias=?2) LIMIT 1",
            [roomid, remark],
          ).length
        )
          throw Error("RECIPIENT_REMARK_NOT_UNIQUE");
        return remark;
      }
      const target = remark || nickName;
      if (!target) throw Error("RECIPIENT_NOT_FOUND");
      return target;
    }
    const target = remark || searchableAlias || nickName;
    if (!target) throw Error("RECIPIENT_NOT_FOUND");
    return target;
  }

  function poll(rawCursor: string) {
    const nowSec = Math.floor(Date.now() / 1000);
    const before = BigInt(nowSec * 1000);
    const position = rawCursor || String((nowSec - INITIAL_LOOKBACK_SEC) * 1000 - 1);
    if (!/^\d{1,19}$/.test(position)) throw Error("INVALID_REQUEST");
    const cursor = BigInt(position);
    if (cursor > 9223372036854775807n) throw Error("INVALID_REQUEST");

    const contacts = enabledContacts();
    if (!contacts.length) return { cursor: String(cursor), messages: [] };

    const rooms = new Map(
      contacts.map(({ username }) => [`Msg_${createHash("md5").update(username).digest("hex")}`, username]),
    );
    const pages: { rel: string; tables: { table: string; roomid: string }[] }[] = [];
    const positions: bigint[] = [];
    const range = "sort_seq > ?1 AND sort_seq < ?2";

    for (const file of fs.readdirSync(path.join(dir, "message")).filter(isMessageShard)) {
      const rel = `message/${file}`;
      const names = query<{ name: string }>(rel, "SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'Msg_*'");
      const tables = names
        .filter(({ name }) => rooms.has(name))
        .map(({ name }) => ({ table: name, roomid: rooms.get(name)! }));
      for (let i = 0; i < tables.length; i += PAGE_LIMIT) {
        const part = tables.slice(i, i + PAGE_LIMIT);
        const sql = part.map(({ table }) => `SELECT sort_seq FROM [${table}] WHERE ${range}`).join(" UNION ALL ");
        const seqs = query<{ sort_seq: bigint }>(rel, `${sql} ORDER BY sort_seq LIMIT ${PAGE_LIMIT + 1}`, [
          cursor,
          before,
        ]);
        if (!seqs.length) continue;
        pages.push({ rel, tables: part });
        for (const row of seqs) positions.push(BigInt(row.sort_seq));
      }
    }

    if (!positions.length) return { cursor: String(cursor), messages: [] };
    positions.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const overflow = positions[PAGE_LIMIT];
    let end = overflow ?? before;
    if (end === positions[0]) end += 1n;

    const rows: RawMessageRow[] = [];
    for (const { rel, tables } of pages) {
      const sql = tables
        .map(
          ({ table }, i) => `
        SELECT ?${i + 3} AS roomid, m.local_id, m.server_id, m.sort_seq, m.local_type, m.create_time,
               m.real_sender_id, m.message_content, m.WCDB_CT_message_content, m.source,
               m.WCDB_CT_source, m.origin_source, n.user_name AS sender
          FROM [${table}] m LEFT JOIN Name2Id n ON n.rowid = m.real_sender_id
         WHERE ${range}`,
        )
        .join(" UNION ALL ");
      const batch = query<RawMessageRow>(rel, sql, [
        cursor,
        end,
        ...tables.map((t) => t.roomid),
      ]);
      for (const row of batch) rows.push(row);
    }

    rows.sort(
      (a, b) =>
        (BigInt(a.sort_seq) < BigInt(b.sort_seq) ? -1 : BigInt(a.sort_seq) > BigInt(b.sort_seq) ? 1 : 0) ||
        a.roomid.localeCompare(b.roomid) ||
        Number(BigInt(a.local_id) - BigInt(b.local_id)),
    );

    const pending = rows.find(
      (row) => BigInt(row.server_id) <= 0n && nowSec - Number(row.create_time) < PENDING_SERVER_ID_TIMEOUT_SEC,
    );
    const messages: Record<string, unknown>[] = [];
    let next = cursor;
    for (const row of rows) {
      const seq = BigInt(row.sort_seq);
      if (pending && seq >= BigInt(pending.sort_seq)) break;
      next = seq;
      if (BigInt(row.server_id) <= 0n) continue;
      const message = decodeMessage(row, account);
      messages.push(message);
    }
    return { cursor: String(next), messages };
  }

  async function media(id: string, signal: AbortSignal) {
    const match = /^([a-f0-9]{64})\.(\d{1,19})\.(\d{1,12})\.([a-f0-9]{32})?$/.exec(id);
    if (!match) throw Error("INVALID_REQUEST");
    const [, scope, localID, time, md5] = match;
    const roomid = enabledContacts().find((row) => mediaScope(account, row.username) === scope)?.username;
    if (!roomid) throw Error("MEDIA_UNAVAILABLE");

    const resource = "message/message_resource.db";
    let resourceHash = "";
    function hashes() {
      if (!resourceHash && keys[resource] && fs.existsSync(path.join(dir, resource))) {
        try {
          const row = query<{ packed_info: Buffer | null }>(
            resource,
            `SELECT r.packed_info FROM MessageResourceInfo r JOIN ChatName2Id c ON c.rowid=r.chat_id
              WHERE c.user_name=? AND r.message_local_id=? AND r.message_create_time=?
                AND (r.message_local_type & 4294967295)=3 ORDER BY r.rowid DESC LIMIT 1`,
            [roomid, BigInt(localID), BigInt(time)],
          )[0];
          resourceHash = resourceMD5(row?.packed_info);
        } catch (error) {
          if (!md5 || !(error instanceof Error) || error.message !== "WECHAT_READ_FAILED") throw error;
        }
      }
      return [...new Set([md5, resourceHash].filter(Boolean))];
    }
    const result = await fetchImage(path.dirname(dir), roomid, hashes, signal);
    if ((await session())?.dir !== dir) throw Error("WECHAT_ACCOUNT_CHANGED");
    return result;
  }

  function selfInfo() {
    const row = query<{ alias: string; nick_name: string }>(
      contactFile,
      "SELECT alias, nick_name FROM contact WHERE delete_flag=0 AND username=? LIMIT 1",
      [account],
    )[0];
    return {
      alias: row?.alias?.trim() || "",
      name: row?.nick_name?.trim() || "",
    };
  }

  return { account, selfInfo, room, recipient, poll, media };
}
