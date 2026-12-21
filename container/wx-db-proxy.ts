import fs from "node:fs";
import path from "node:path";
import { dlopen, toArrayBuffer, type Pointer } from "bun:ffi";

const lib = dlopen("/usr/local/lib/libsqlcipher.so", {
  sqlite3_open_v2: { args: ["buffer", "buffer", "i32", "ptr"], returns: "i32" },
  sqlite3_close_v2: { args: ["ptr"], returns: "i32" },
  sqlite3_exec: { args: ["ptr", "buffer", "ptr", "ptr", "ptr"], returns: "i32" },
  sqlite3_prepare_v2: { args: ["ptr", "buffer", "i32", "buffer", "ptr"], returns: "i32" },
  sqlite3_bind_int64: { args: ["ptr", "i32", "i64"], returns: "i32" },
  sqlite3_bind_text: { args: ["ptr", "i32", "buffer", "i32", "i64"], returns: "i32" },
  sqlite3_step: { args: ["ptr"], returns: "i32" },
  sqlite3_finalize: { args: ["ptr"], returns: "i32" },
  sqlite3_column_count: { args: ["ptr"], returns: "i32" },
  sqlite3_column_name: { args: ["ptr", "i32"], returns: "cstring" },
  sqlite3_column_type: { args: ["ptr", "i32"], returns: "i32" },
  sqlite3_column_int64: { args: ["ptr", "i32"], returns: "i64" },
  sqlite3_column_double: { args: ["ptr", "i32"], returns: "f64" },
  sqlite3_column_text: { args: ["ptr", "i32"], returns: "ptr" },
  sqlite3_column_blob: { args: ["ptr", "i32"], returns: "ptr" },
  sqlite3_column_bytes: { args: ["ptr", "i32"], returns: "i32" },
}).symbols;

const SQLITE_OPEN_READONLY = 1;
const SQLITE_ROW = 100;
const SQLITE_DONE = 101;
const SQLITE_TRANSIENT = -1n;
const decoder = new TextDecoder();
const cstring = (text: string) => Buffer.from(text + "\0");

function check(rc: number) {
  if (rc !== 0) throw Error(`LOCAL_DATABASE_READ_FAILED:${rc}`);
}

function readColumn(statement: Pointer, index: number): unknown {
  const type = lib.sqlite3_column_type(statement, index);
  if (type === 1) return lib.sqlite3_column_int64(statement, index);
  if (type === 2) return lib.sqlite3_column_double(statement, index);
  if (type === 5) return null;
  const data = type === 3 ? lib.sqlite3_column_text(statement, index) : lib.sqlite3_column_blob(statement, index);
  const size = lib.sqlite3_column_bytes(statement, index);
  if (!size) return type === 3 ? "" : Buffer.alloc(0);
  if (!data || size < 0 || size > 8 << 20) throw Error("INVALID_MESSAGE_OR_OVERSIZED_CONTENT");
  const bytes = new Uint8Array(toArrayBuffer(data, 0, size));
  return type === 3 ? decoder.decode(bytes) : Buffer.from(bytes);
}

class ReadOnlyDB {
  private handle: Pointer | null = null;

  constructor(file: string, keyHex: string) {
    const out = new BigUint64Array(1);
    const rc = lib.sqlite3_open_v2(cstring(file), out, SQLITE_OPEN_READONLY, null);
    this.handle = Number(out[0]) as Pointer;
    if (rc !== 0 || !this.handle) {
      this.close();
      throw Error(`LOCAL_DATABASE_OPEN_FAILED:${rc}`);
    }
    try {
      this.exec(
        `PRAGMA key="x'${keyHex}'"; PRAGMA cipher_page_size=4096; PRAGMA query_only=ON; PRAGMA busy_timeout=500; PRAGMA cache_size=-2048;`,
      );
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() {
    if (this.handle) {
      lib.sqlite3_close_v2(this.handle);
      this.handle = null;
    }
  }

  private exec(sql: string) {
    if (!this.handle) throw Error("LOCAL_DATABASE_OPEN_FAILED");
    const bytes = cstring(sql);
    try {
      check(lib.sqlite3_exec(this.handle, bytes, null, null, null));
    } finally {
      bytes.fill(0);
    }
  }

  query(sql: string, params: unknown[]): Record<string, unknown>[] {
    if (!this.handle) throw Error("LOCAL_DATABASE_OPEN_FAILED");
    const out = new BigUint64Array(1);
    check(lib.sqlite3_prepare_v2(this.handle, cstring(sql), -1, out, null));
    const statement = Number(out[0]) as Pointer;
    if (!statement) throw Error("LOCAL_DATABASE_READ_FAILED");
    try {
      for (const [index, raw] of params.entries()) {
        if (typeof raw === "bigint") {
          check(lib.sqlite3_bind_int64(statement, index + 1, raw));
        } else if (typeof raw === "number") {
          check(lib.sqlite3_bind_int64(statement, index + 1, BigInt(Math.trunc(raw))));
        } else if (typeof raw === "string") {
          const text = cstring(raw);
          check(lib.sqlite3_bind_text(statement, index + 1, text, text.length - 1, SQLITE_TRANSIENT));
        } else {
          throw Error("INVALID_QUERY_PARAM");
        }
      }
      const names = Array.from({ length: lib.sqlite3_column_count(statement) }, (_, i) =>
        String(lib.sqlite3_column_name(statement, i)),
      );
      const rows: Record<string, unknown>[] = [];
      for (;;) {
        const rc = lib.sqlite3_step(statement);
        if (rc === SQLITE_DONE) return rows;
        if (rc !== SQLITE_ROW) throw Error(`LOCAL_DATABASE_READ_FAILED:${rc}`);
        const row: Record<string, unknown> = {};
        for (const [i, name] of names.entries()) row[name] = readColumn(statement, i);
        rows.push(row);
      }
    } finally {
      lib.sqlite3_finalize(statement);
    }
  }
}

const allowedRoot = path.resolve(process.env.WEBOX_HOME || "/webox/state/home", "xwechat_files");
const pool = new Map<string, { db: ReadOnlyDB; key: string; ino: bigint }>();

function resolveDBPath(input: string): string {
  const resolved = fs.realpathSync(input);
  if (resolved !== input || !resolved.startsWith(allowedRoot + path.sep) || !resolved.endsWith(".db")) {
    throw Error("DB_PATH_FORBIDDEN");
  }
  return resolved;
}

function getDB(file: string, keyHex: string): ReadOnlyDB {
  const normalized = keyHex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) throw Error("INVALID_HEX_KEY");
  const st = fs.statSync(file, { bigint: true });
  const existing = pool.get(file);
  if (existing && existing.key === normalized && existing.ino === st.ino) {
    return existing.db;
  }
  existing?.db.close();
  const db = new ReadOnlyDB(file, normalized);
  pool.set(file, { db, key: normalized, ino: st.ino });
  return db;
}

function closeDB(file: string) {
  const existing = pool.get(file);
  if (existing) {
    existing.db.close();
    pool.delete(file);
  }
}

export function closeAll() {
  for (const entry of pool.values()) entry.db.close();
  pool.clear();
}

export function readRows<T>(file: string, key: string, sql: string, params: unknown[] = []): T[] {
  const resolved = resolveDBPath(file);
  try {
    return getDB(resolved, key).query(sql, params) as T[];
  } catch {
    closeDB(resolved);
    throw Error("WECHAT_READ_FAILED");
  }
}
