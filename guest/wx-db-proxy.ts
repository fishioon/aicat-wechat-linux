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
  if (type === 1) return { $i64: lib.sqlite3_column_int64(statement, index).toString() };
  if (type === 2) return lib.sqlite3_column_double(statement, index);
  if (type === 5) return null;
  const data = type === 3 ? lib.sqlite3_column_text(statement, index) : lib.sqlite3_column_blob(statement, index);
  const size = lib.sqlite3_column_bytes(statement, index);
  if (!size) return type === 3 ? "" : { $b64: "" };
  if (!data || size < 0 || size > 8 << 20) throw Error("INVALID_MESSAGE_OR_OVERSIZED_CONTENT");
  const bytes = new Uint8Array(toArrayBuffer(data, 0, size));
  return type === 3 ? decoder.decode(bytes) : { $b64: Buffer.from(bytes).toString("base64") };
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
        if (typeof raw === "number") {
          check(lib.sqlite3_bind_int64(statement, index + 1, BigInt(Math.trunc(raw))));
        } else if (raw && typeof raw === "object" && typeof (raw as { $i64?: unknown }).$i64 === "string") {
          check(lib.sqlite3_bind_int64(statement, index + 1, BigInt((raw as { $i64: string }).$i64)));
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
  const resolved = path.resolve(input);
  if (!resolved.startsWith(allowedRoot + path.sep) || !resolved.endsWith(".db")) {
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

function closeAll() {
  for (const entry of pool.values()) entry.db.close();
  pool.clear();
}

const socketPath = process.env.WEBOX_DB_PROXY_SOCKET?.trim() || "/webox/runtime/db.sock";
fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
fs.rmSync(socketPath, { force: true });

const server = Bun.serve({
  unix: socketPath,
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return new Response(null, { status: 204 });
    }
    if (request.method === "POST" && url.pathname === "/query") {
      let file = "";
      try {
        const body = (await request.json()) as {
          db?: string;
          key?: string;
          sql?: string;
          params?: unknown[];
        };
        if (typeof body.db !== "string" || typeof body.key !== "string" || typeof body.sql !== "string") {
          return Response.json({ error: "INVALID_QUERY_REQUEST" }, { status: 400 });
        }
        file = resolveDBPath(body.db);
        const db = getDB(file, body.key);
        const rows = db.query(body.sql, Array.isArray(body.params) ? body.params : []);
        return Response.json({ rows });
      } catch (error) {
        if (file) closeDB(file);
        const message = error instanceof Error ? error.message : "LOCAL_DATABASE_READ_FAILED";
        return Response.json({ error: message }, { status: 500 });
      }
    }
    return new Response("Not Found", { status: 404 });
  },
});

const shutdown = () => {
  server.stop();
  closeAll();
  fs.rmSync(socketPath, { force: true });
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
