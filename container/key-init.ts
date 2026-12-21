import fs from "node:fs";
import path from "node:path";
import { createHmac, pbkdf2Sync, timingSafeEqual } from "node:crypto";
import { readRows } from "./wx-db-proxy";

const PAGE_SIZE = 4096;
const SALT_SIZE = 16;
const KEY_SIZE = 32;
const HMAC_SIZE = 64;
const KDF_ITER = 256000;
const FAST_KDF_ITER = 2;
const RETRY_COOLDOWN_MS = 15000;

type KeyFile = {
  wxid: string;
  dbDir: string;
  keys: Record<string, string>;
};

type ScanOutput = {
  pairCandidates: [string, string][];
  masterCandidates: string[];
};

export type InitState =
  | { status: "ready"; keys: Record<string, string> }
  | { status: "initializing" }
  | { status: "failed"; error: string };

const state = process.env.WEBOX_STATE_DIR!;
const contactFile = "contact/contact.db";

let activeJob: { account: string; promise: Promise<void> } | null = null;
let lastFailure: { account: string; error: string; at: number } | null = null;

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

function hmacCheckPageKey(pageKey: Buffer, page1: Buffer): boolean {
  if (pageKey.length !== KEY_SIZE || page1.length < PAGE_SIZE) return false;
  const macSalt = Buffer.allocUnsafe(SALT_SIZE);
  for (let i = 0; i < SALT_SIZE; i++) macSalt[i] = page1[i] ^ 0x3a;
  const macKey = pbkdf2Sync(pageKey, macSalt, FAST_KDF_ITER, KEY_SIZE, "sha512");
  const hm = createHmac("sha512", macKey);
  hm.update(page1.subarray(SALT_SIZE, PAGE_SIZE - HMAC_SIZE));
  hm.update(Buffer.from([1, 0, 0, 0]));
  return timingSafeEqual(hm.digest(), page1.subarray(PAGE_SIZE - HMAC_SIZE, PAGE_SIZE));
}

function effectivePageKey(candidate: Buffer, page1: Buffer): Buffer | null {
  if (candidate.length !== KEY_SIZE || page1.length < PAGE_SIZE || isPlainSQLite(page1)) return null;
  if (hmacCheckPageKey(candidate, page1)) return Buffer.from(candidate);
  const derived = pbkdf2Sync(candidate, page1.subarray(0, SALT_SIZE), KDF_ITER, KEY_SIZE, "sha512");
  return hmacCheckPageKey(derived, page1) ? derived : null;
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

function resolveKeysFromScan(dbDir: string, scan: ScanOutput): Record<string, string> {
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
  for (const [keyHex, saltHex] of scan.pairCandidates) {
    if (!/^[0-9a-f]{64}$/i.test(keyHex)) continue;
    const raw = Buffer.from(keyHex, "hex");
    const targets = saltHex ? (saltToRels.get(saltHex.toLowerCase()) ?? []) : rels;
    for (const rel of targets) {
      if (keys[rel]) continue;
      const p1 = page1Map.get(rel);
      if (!p1) continue;
      const eff = effectivePageKey(raw, p1);
      if (eff) keys[rel] = eff.toString("hex");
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
        keys[rel] = eff.toString("hex");
        break;
      }
    }
  }

  return keys;
}

function verifyCoreDatabases(dbDir: string, keys: Record<string, string>): boolean {
  const checks: { rel: string; tables: string[] }[] = [{ rel: contactFile, tables: ["contact"] }];
  const msgDir = path.join(dbDir, "message");
  const shards = fs.existsSync(msgDir)
    ? fs
        .readdirSync(msgDir, { withFileTypes: true })
        .filter((e) => !e.isDirectory() && isMessageShard(e.name))
        .map((e) => `message/${e.name}`)
        .sort()
    : [];
  if (shards.length === 0) return false;
  for (const shard of shards) checks.push({ rel: shard, tables: ["Name2Id"] });
  if (fs.existsSync(path.join(msgDir, "message_resource.db"))) {
    checks.push({
      rel: "message/message_resource.db",
      tables: ["ChatName2Id", "MessageResourceInfo", "MessageResourceDetail"],
    });
  }

  for (const check of checks) {
    const keyHex = keys[check.rel];
    const fullPath = path.join(dbDir, check.rel);
    if (!keyHex || !fs.existsSync(fullPath)) return false;
    for (const table of check.tables) {
      const rows = readRows<{ ok: bigint }>(
        fullPath,
        keyHex,
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?) AS ok",
        [table],
      );
      if (!rows[0] || Number(rows[0].ok) !== 1) return false;
    }
  }
  return true;
}

function saveKeyFile(keyFilePath: string, material: KeyFile) {
  fs.mkdirSync(path.dirname(keyFilePath), { recursive: true, mode: 0o700 });
  if (fs.existsSync(keyFilePath)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backup = `${keyFilePath}.backup-${stamp}`;
    fs.copyFileSync(keyFilePath, backup);
    fs.chmodSync(backup, 0o600);
  }
  const tmp = `${keyFilePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(material, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, keyFilePath);
}

function readMatchingKeys(account: string): Record<string, string> | null {
  try {
    const access = JSON.parse(fs.readFileSync(path.join(state, "wechat.key"), "utf8")) as KeyFile;
    if (access.wxid !== account || accountIDFromDBDir(access.dbDir) !== account || !access.keys?.[contactFile]) {
      return null;
    }
    return access.keys;
  } catch {
    return null;
  }
}

async function runKeyScan(account: string, dbDir: string) {
  const proc = Bun.spawn([process.execPath, path.join(import.meta.dir, "wx-key.ts")], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill("SIGKILL"), 60000);
  let stdout = "";
  let stderr = "";
  let code = -1;
  try {
    [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
  } finally {
    clearTimeout(timer);
  }
  if (code !== 0) {
    throw Error(stderr.trim() || `KEY_SCAN_FAILED:${code}`);
  }
  const scan = JSON.parse(stdout) as ScanOutput;
  const keys = resolveKeysFromScan(dbDir, scan);
  if (!verifyCoreDatabases(dbDir, keys)) {
    throw Error("WECHAT_KEY_VERIFY_FAILED");
  }
  saveKeyFile(path.join(state, "wechat.key"), { wxid: account, dbDir, keys });
}

export function ensureKeys(account: string, dbDir: string): InitState {
  const existing = readMatchingKeys(account);
  if (existing) {
    lastFailure = null;
    return { status: "ready", keys: existing };
  }
  if (activeJob?.account === account) {
    return { status: "initializing" };
  }
  if (lastFailure && lastFailure.account === account && Date.now() - lastFailure.at < RETRY_COOLDOWN_MS) {
    return { status: "failed", error: lastFailure.error };
  }
  const job = runKeyScan(account, dbDir)
    .then(() => {
      lastFailure = null;
    })
    .catch((error) => {
      lastFailure = {
        account,
        error: error instanceof Error ? error.message : String(error),
        at: Date.now(),
      };
    })
    .finally(() => {
      if (activeJob?.promise === job) activeJob = null;
    });
  activeJob = { account, promise: job };
  return { status: "initializing" };
}
