import fs from "node:fs";
import path from "node:path";
import { createHmac, pbkdf2Sync, timingSafeEqual } from "node:crypto";
import type { DBProxyClient } from "./db-proxy";

const PAGE_SIZE = 4096;
const SALT_SIZE = 16;
const KEY_SIZE = 32;
const HMAC_SIZE = 64;
const KDF_ITER = 256000;
const FAST_KDF_ITER = 2;

export type KeyMode = "raw" | "derived";

export type KeyFile = {
  wxid: string;
  dbDir: string;
  keys: Record<string, string>;
};

export type GuestScanOutput = {
  pids: number[];
  readableProcesses: number;
  scannedBytes: number;
  sqlcipherMaskExtracted: boolean;
  configCipherBlobs: number;
  pairCandidates: [string, string][];
  masterCandidates: string[];
};

export type DBVerifyEntry = {
  path: string;
  ok: boolean;
  mode?: KeyMode;
  tables?: Record<string, number>;
  error?: string;
};

export type VerificationReport = {
  wxid: string;
  dbDir: string;
  allOK: boolean;
  matchedKeyCount: number;
  databases: DBVerifyEntry[];
  backupPath?: string;
};

function isPlainSQLite(buf: Buffer): boolean {
  return buf.length >= 15 && buf.subarray(0, 15).toString("ascii") === "SQLite format 3";
}

function readPage1(filePath: string): Buffer | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(PAGE_SIZE);
    const n = fs.readSync(fd, buf, 0, PAGE_SIZE, 0);
    return n === PAGE_SIZE ? buf : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readStablePage1(filePath: string): Buffer | null {
  for (let attempt = 0; attempt < 3; attempt++) {
    const a = readPage1(filePath);
    if (!a) return null;
    const b = readPage1(filePath);
    if (b && a.equals(b)) return a;
    Bun.sleepSync(30);
  }
  return null;
}

export function hmacCheckPageKey(pageKey: Buffer, page1: Buffer): boolean {
  if (pageKey.length !== KEY_SIZE || page1.length < PAGE_SIZE) return false;
  const macSalt = Buffer.allocUnsafe(SALT_SIZE);
  for (let i = 0; i < SALT_SIZE; i++) macSalt[i] = page1[i] ^ 0x3a;
  const macKey = pbkdf2Sync(pageKey, macSalt, FAST_KDF_ITER, KEY_SIZE, "sha512");
  const hm = createHmac("sha512", macKey);
  hm.update(page1.subarray(SALT_SIZE, PAGE_SIZE - HMAC_SIZE));
  hm.update(Buffer.from([1, 0, 0, 0]));
  return timingSafeEqual(hm.digest(), page1.subarray(PAGE_SIZE - HMAC_SIZE, PAGE_SIZE));
}

export function effectivePageKey(candidate: Buffer, page1: Buffer): { key: Buffer; mode: KeyMode } | null {
  if (candidate.length !== KEY_SIZE || page1.length < PAGE_SIZE || isPlainSQLite(page1)) return null;
  if (hmacCheckPageKey(candidate, page1)) {
    return { key: Buffer.from(candidate), mode: "raw" };
  }
  const derived = pbkdf2Sync(candidate, page1.subarray(0, SALT_SIZE), KDF_ITER, KEY_SIZE, "sha512");
  if (hmacCheckPageKey(derived, page1)) {
    return { key: derived, mode: "derived" };
  }
  return null;
}

export function isMessageShard(name: string): boolean {
  return /^message_\d+\.db$/.test(name);
}

export function accountIDFromDBDir(dbDir: string): string {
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

function listEncryptedDBs(dbDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith(".db")) {
        const p1 = readPage1(full);
        if (p1 && !isPlainSQLite(p1)) {
          out.push(path.relative(dbDir, full).split(path.sep).join("/"));
        }
      }
    }
  };
  walk(dbDir);
  out.sort();
  return out;
}

export function resolveKeysFromScan(dbDir: string, scan: GuestScanOutput): {
  keys: Record<string, string>;
  modes: Record<string, KeyMode>;
} {
  const rels = listEncryptedDBs(dbDir);
  const page1Map = new Map<string, Buffer>();
  const saltToRels = new Map<string, string[]>();

  for (const rel of rels) {
    const p1 = readStablePage1(path.join(dbDir, rel));
    if (!p1) continue;
    page1Map.set(rel, p1);
    const saltHex = p1.subarray(0, SALT_SIZE).toString("hex");
    const list = saltToRels.get(saltHex) ?? [];
    list.push(rel);
    saltToRels.set(saltHex, list);
  }

  const keys: Record<string, string> = {};
  const modes: Record<string, KeyMode> = {};

  for (const [keyHex, saltHex] of scan.pairCandidates) {
    if (!/^[0-9a-f]{64}$/i.test(keyHex)) continue;
    const raw = Buffer.from(keyHex, "hex");
    const targets = saltHex ? (saltToRels.get(saltHex.toLowerCase()) ?? []) : rels;
    for (const rel of targets) {
      if (keys[rel]) continue;
      const p1 = page1Map.get(rel);
      if (!p1) continue;
      const eff = effectivePageKey(raw, p1);
      if (eff) {
        keys[rel] = eff.key.toString("hex");
        modes[rel] = eff.mode;
      }
    }
  }

  const masters = scan.masterCandidates
    .filter((h) => /^[0-9a-f]{64}$/i.test(h))
    .map((h) => Buffer.from(h, "hex"));

  for (const rel of rels) {
    if (keys[rel]) continue;
    const p1 = page1Map.get(rel);
    if (!p1) continue;
    for (const master of masters) {
      const eff = effectivePageKey(master, p1);
      if (eff) {
        keys[rel] = eff.key.toString("hex");
        modes[rel] = eff.mode;
        break;
      }
    }
  }

  return { keys, modes };
}

export async function verifyCoreDatabases(
  proxy: DBProxyClient,
  dbDir: string,
  keys: Record<string, string>,
  modes: Record<string, KeyMode> = {},
): Promise<VerificationReport> {
  const checks: { rel: string; tables: string[] }[] = [
    { rel: "contact/contact.db", tables: ["contact"] },
  ];

  const msgDir = path.join(dbDir, "message");
  const shards: string[] = [];
  if (fs.existsSync(msgDir)) {
    for (const entry of fs.readdirSync(msgDir, { withFileTypes: true })) {
      if (!entry.isDirectory() && isMessageShard(entry.name)) {
        shards.push(`message/${entry.name}`);
      }
    }
  }
  shards.sort();
  for (const shard of shards) {
    checks.push({ rel: shard, tables: ["Name2Id"] });
  }
  if (fs.existsSync(path.join(msgDir, "message_resource.db"))) {
    checks.push({
      rel: "message/message_resource.db",
      tables: ["ChatName2Id", "MessageResourceInfo", "MessageResourceDetail"],
    });
  }

  const databases: DBVerifyEntry[] = [];
  let allOK = shards.length > 0;
  if (shards.length === 0) {
    databases.push({ path: "message/message_0.db", ok: false, error: "no message shard databases found" });
  }

  for (const check of checks) {
    const keyHex = keys[check.rel];
    const fullPath = path.join(dbDir, check.rel);
    if (!keyHex || !fs.existsSync(fullPath)) {
      allOK = false;
      databases.push({ path: check.rel, ok: false, error: "missing key or database file" });
      continue;
    }
    try {
      const tables: Record<string, number> = {};
      for (const table of check.tables) {
        const exists = await proxy.queryOne<{ ok: bigint }>(
          fullPath,
          keyHex,
          "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?) AS ok",
          [table],
        );
        if (!exists || Number(exists.ok) !== 1) {
          throw Error(`table not found: ${table}`);
        }
        const count = await proxy.queryOne<{ c: bigint }>(fullPath, keyHex, `SELECT count(*) AS c FROM [${table}]`);
        tables[table] = Number(count?.c ?? 0n);
      }
      databases.push({ path: check.rel, ok: true, mode: modes[check.rel], tables });
    } catch (error) {
      allOK = false;
      databases.push({
        path: check.rel,
        ok: false,
        mode: modes[check.rel],
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    wxid: accountIDFromDBDir(dbDir),
    dbDir,
    allOK,
    matchedKeyCount: Object.keys(keys).length,
    databases,
  };
}

export function saveKeyFileWithBackup(keyFilePath: string, material: KeyFile): string | undefined {
  fs.mkdirSync(path.dirname(keyFilePath), { recursive: true, mode: 0o700 });
  let backupPath: string | undefined;
  if (fs.existsSync(keyFilePath)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    backupPath = `${keyFilePath}.backup-${stamp}`;
    fs.copyFileSync(keyFilePath, backupPath);
    fs.chmodSync(backupPath, 0o600);
  }
  const tmp = `${keyFilePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(material, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, keyFilePath);
  return backupPath;
}
