import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { decodeEmoticon, decodeFile, decodeMessage, toRoom, type AppRow, type RawContactRow, type RawMessageRow } from "./decode";
import { fetchEmoticon, fetchFile, fetchImage, hasFullImage, mediaScope, resourceMD5 } from "./media";
import { readRows } from "./wx-db-proxy";
import { checkMainWindow } from "./wx-send";

const PAGE_LIMIT = 200;
const INITIAL_LOOKBACK_SEC = 5 * 24 * 3600;
const PENDING_SERVER_ID_TIMEOUT_SEC = 60;

function compileRemarkPattern(raw: unknown, code: string): RegExp | null {
  if (typeof raw !== "string") throw Error(code);
  const pattern = raw.trim();
  if (!pattern) return null;
  if (pattern.length > 256 || /[\0\r\n]/.test(pattern)) throw Error(code);
  try {
    return new RegExp(pattern);
  } catch {
    throw Error(code);
  }
}

const containerDirect = compileRemarkPattern(process.env.WECHAT_DIRECT_REMARK_PATTERN ?? "", "INVALID_DIRECT_REMARK_PATTERN");
const containerGroup = compileRemarkPattern(process.env.WECHAT_GROUP_REMARK_PATTERN ?? "", "INVALID_GROUP_REMARK_PATTERN");

function containerAllows(roomid: string, remark: string | null) {
  const rule = roomid.endsWith("@chatroom") ? containerGroup : containerDirect;
  const value = remark?.trim();
  return !rule || (!!value && rule.test(value));
}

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
const sessionFile = "session/session.db";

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

  type SyncContact = Pick<RawContactRow, "username" | "remark">;
  function activeContacts(cursor: bigint): SyncContact[] {
    if (!keys[sessionFile]) return enabledContacts();
    let sessions: { username: string }[];
    try {
      sessions = query<{ username: string }>(
        sessionFile,
        "SELECT username FROM SessionTable WHERE last_timestamp >= ?",
        [(cursor + 1n) / 1000n],
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error instanceof Error && error.message === "WECHAT_READ_FAILED"))
        return enabledContacts();
      throw error;
    }
    const contacts: SyncContact[] = [];
    for (let i = 0; i < sessions.length; i += PAGE_LIMIT) {
      const ids = sessions.slice(i, i + PAGE_LIMIT).map((s) => s.username);
      contacts.push(...query<SyncContact>(
        contactFile,
        `SELECT username, remark FROM contact WHERE delete_flag=0 AND username IN (${ids.map(() => "?").join(",")})`,
        ids,
      ));
    }
    return contacts;
  }

  function room(roomid: string) {
    if (!roomid || roomid.length > 256 || roomid.includes("\0")) throw Error("INVALID_REQUEST");
    const row = query<RawContactRow>(
      contactFile,
      "SELECT username, remark, nick_name, alias, big_head_url, small_head_url FROM contact WHERE delete_flag=0 AND username=? LIMIT 1",
      [roomid],
    )[0];
    if (!row) return null;
    return { ...toRoom(row), remark: row.remark?.trim() || "" };
  }

  function recipient(roomid: string, expectedRemark?: string) {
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
      if (!containerAllows(roomid, row.remark) || (expectedRemark !== undefined && expectedRemark !== remark)) {
        throw Error("RECIPIENT_REMARK_MISSING");
      }
      if (!remark) throw Error("RECIPIENT_REMARK_MISSING");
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

    const contacts = activeContacts(cursor);
    if (!contacts.length) return { cursor: String(cursor), messages: [] };

    const rooms = new Map(
      contacts.map(({ username, remark }) => [
        `Msg_${createHash("md5").update(username).digest("hex")}`,
        { roomid: username, sync: containerAllows(username, remark) },
      ]),
    );
    const pages: { rel: string; tables: { table: string; roomid: string }[] }[] = [];
    const positions: bigint[] = [];
    const range = "sort_seq > ?1 AND sort_seq < ?2";

    const candidates = [...rooms.keys()];
    for (const file of fs.readdirSync(path.join(dir, "message")).filter(isMessageShard)) {
      const rel = `message/${file}`;
      for (let i = 0; i < candidates.length; i += PAGE_LIMIT) {
        const batch = candidates.slice(i, i + PAGE_LIMIT);
        const names = query<{ name: string }>(
          rel,
          `SELECT name FROM sqlite_master WHERE type='table' AND name IN (${batch.map(() => "?").join(",")})`,
          batch,
        );
        if (!names.length) continue;
        const part = names.map(({ name }) => ({ table: name, ...rooms.get(name)! }));
        const sql = part.map(({ table }) => `SELECT sort_seq FROM [${table}] WHERE ${range}`).join(" UNION ALL ");
        const seqs = query<{ sort_seq: bigint }>(rel, `${sql} ORDER BY sort_seq LIMIT ${PAGE_LIMIT + 1}`, [
          cursor,
          before,
        ]);
        if (!seqs.length) continue;
        const admitted = part.filter((room) => room.sync);
        if (admitted.length) pages.push({ rel, tables: admitted });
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
    const limit = pending ? BigInt(pending.sort_seq) : end;
    let next = cursor;
    for (const seq of positions) {
      if (seq >= limit) break;
      next = seq;
    }
    for (const row of rows) {
      if (BigInt(row.sort_seq) >= limit) break;
      if (BigInt(row.server_id) <= 0n) continue;
      const message = decodeMessage(row, account);
      messages.push(message);
    }
    const roomIDs = new Set(messages.map((msg) => msg.roomid));
    const room_remarks = Object.fromEntries(
      contacts.filter((c) => roomIDs.has(c.username)).map((c) => [c.username, c.remark?.trim() || ""]),
    );
    return { cursor: String(next), messages, room_remarks };
  }

  function resourceHash(roomid: string, localID: string, time: string, type: number) {
    const resource = "message/message_resource.db";
    if (!keys[resource] || !fs.existsSync(path.join(dir, resource))) return "";
    const row = query<{ packed_info: Buffer | null }>(
      resource,
      `SELECT r.packed_info FROM MessageResourceInfo r JOIN ChatName2Id c ON c.rowid=r.chat_id
        WHERE c.user_name=? AND r.message_local_id=? AND r.message_create_time=?
          AND (r.message_local_type & 4294967295)=? ORDER BY r.rowid DESC LIMIT 1`,
      [roomid, BigInt(localID), BigInt(time), type],
    )[0];
    return resourceMD5(row?.packed_info);
  }

  function resolveAttachment(id: string) {
    const match = /^(file|emoticon)\.([a-f0-9]{64})\.(\d{1,19})\.(\d{1,12})\.(\d{1,19})$/.exec(id);
    if (!match) throw Error("INVALID_REQUEST");
    const [, kind, scope, localID, time, serverID] = match;
    const contact = enabledContacts().find((row) => mediaScope(account, row.username) === scope);
    if (!contact || !containerAllows(contact.username, contact.remark)) throw Error("MEDIA_UNAVAILABLE");
    const roomid = contact.username;
    const table = "Msg_" + createHash("md5").update(roomid).digest("hex");
    for (const shard of fs.readdirSync(path.join(dir, "message")).filter(isMessageShard)) {
      const rel = "message/" + shard;
      if (!query(rel, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", [table]).length) continue;
      const row = query<AppRow>(
        rel,
        `SELECT server_id, local_type, message_content, WCDB_CT_message_content FROM [${table}]
          WHERE local_id=? AND create_time=? AND (local_type & 4294967295) IN (47,49)`,
        [BigInt(localID), BigInt(time)],
      )[0];
      if (!row) continue;
      if (kind === "emoticon") {
        if (String(row.server_id) !== serverID) continue;
        const hash = decodeEmoticon(row);
        if (hash) return { hash, time: Number(time) };
        continue;
      }
      if ((row.local_type & 0xffffffffn) !== 49n) continue;
      const file = decodeFile(row);
      if (!file || (String(row.server_id) !== serverID && file.replaces !== serverID)) continue;
      if (!file.md5) file.md5 = resourceHash(roomid, localID, time, 49);
      return file;
    }
    throw Error("MEDIA_UNAVAILABLE");
  }

  function resolveImageTarget(id: string) {
    const match = /^([a-f0-9]{64})\.(\d{1,19})\.(\d{1,12})\.([a-f0-9]{32})?$/.exec(id);
    if (!match) return null;
    const [, scope, localID, time, md5] = match;
    const roomid = enabledContacts().find((row) => mediaScope(account, row.username) === scope)?.username;
    if (!roomid) return null;
    let hash = "";
    const hashes = () => {
      try {
        hash ||= resourceHash(roomid, localID, time, 3);
      } catch (error) {
        if (!md5 || !(error instanceof Error) || error.message !== "WECHAT_READ_FAILED") throw error;
      }
      return [...new Set([md5, hash].filter(Boolean))];
    };
    return { roomid, hashes };
  }

  function hasImage(id: string): boolean {
    const target = resolveImageTarget(id);
    if (!target) return false;
    return hasFullImage(path.dirname(dir), target.roomid, target.hashes());
  }

  async function media(id: string, signal: AbortSignal, openChat?: (term: string) => Promise<void>) {
    if (id.startsWith("file.") || id.startsWith("emoticon.")) {
      signal.throwIfAborted();
      const target = resolveAttachment(id);
      const result = "hash" in target
        ? await fetchEmoticon(path.dirname(dir), target.time, target.hash)
        : { data: await fetchFile(path.dirname(dir), target, signal), filename: target.filename };
      if ((await session())?.dir !== dir) throw Error("WECHAT_ACCOUNT_CHANGED");
      return result;
    }
    if (!/^([a-f0-9]{64})\.(\d{1,19})\.(\d{1,12})\.([a-f0-9]{32})?$/.test(id)) throw Error("INVALID_REQUEST");
    const target = resolveImageTarget(id);
    if (!target) throw Error("MEDIA_UNAVAILABLE");
    const { roomid, hashes } = target;
    const result = await fetchImage(
      path.dirname(dir),
      roomid,
      hashes,
      signal,
      openChat
        ? {
            onNeedTrigger: async () => {
              let term = "";
              try {
                term = recipient(roomid);
              } catch {
                return;
              }
              await openChat(term);
            },
          }
        : undefined,
    );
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

  return { account, selfInfo, room, recipient, poll, hasImage, media };
}
