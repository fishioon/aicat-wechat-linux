import fs from "node:fs";
import path from "node:path";
import { dlopen, ptr } from "bun:ffi";

const CHUNK_SIZE = 2 * 1024 * 1024;
const HEX_PATTERN_LEN = 96;
const KEY_SIZE = 32;
const CONFIG_CIPHER_NAME = Buffer.from("com.Tencent.WCDB.Config.Cipher", "ascii");
const CONFIG_BLOB_MAX = 1024;
const MAX_NAME_ADDRS = 256;
const MAX_CONFIG_PTRS = 512;
const MIN_USER_ADDR = 0x10000n;
const MAX_USER_ADDR = 0x0000800000000000n;

const DEFAULT_CONFIG_XOR_MASK = Buffer.from(
  "d2c7442458020000004889442450488b450048844c2448488944254048584c24",
  "hex",
);
const DEFAULT_SQLCIPHER_XOR_MASK_ARM64 = Buffer.from(
  "b8ec38291bd59c963f4654d8f9d7437e1acc81a6cad6313c7bd0f5e73238d4af",
  "hex",
);
const ARM64_PASSWORD_KDF = Buffer.from(
  "888247a9813640b9630640b9842640f9860640b9690640f9081940f9e90300f900013fd6",
  "hex",
);
const ARM64_HMAC_KDF = Buffer.from(
  "888247a9831240b962a640a9813640b9e703032a842a40f9860a40b9081940f9e90300f900013fd6",
  "hex",
);

const libc = dlopen("libc.so.6", {
  open: { args: ["buffer", "i32"], returns: "i32" },
  close: { args: ["i32"], returns: "i32" },
  pread: { args: ["i32", "ptr", "u64", "i64"], returns: "i64" },
}).symbols;

type Region = { start: bigint; end: bigint; writable: boolean };
type LoadSeg = { off: number; va: bigint; filesz: number; flags: number };

function isHexByte(ch: number): boolean {
  return (ch >= 48 && ch <= 57) || (ch >= 97 && ch <= 102) || (ch >= 65 && ch <= 70);
}

function isProbableRawKey(buf: Buffer): boolean {
  if (buf.length !== KEY_SIZE) return false;
  const seen = new Uint8Array(256);
  let distinct = 0;
  for (let i = 0; i < buf.length; i++) {
    if (!seen[buf[i]]) {
      seen[buf[i]] = 1;
      distinct++;
    }
  }
  return distinct >= 15;
}

function xorRepeat(data: Buffer, mask: Buffer): Buffer {
  const out = Buffer.allocUnsafe(data.length);
  for (let i = 0; i < data.length; i++) {
    out[i] = data[i] ^ mask[i % mask.length];
  }
  return out;
}

function preadInto(fd: number, target: Buffer, length: number, addr: bigint): number {
  const n = Number(libc.pread(fd, ptr(target), BigInt(length), addr));
  return n > 0 ? n : 0;
}

function extractSQLCipherMaskFromELF(execPath: string): Buffer | null {
  try {
    const img = fs.readFileSync(execPath);
    if (img.length < 64) return null;
    if (img[0] !== 0x7f || img[1] !== 0x45 || img[2] !== 0x4c || img[3] !== 0x46) return null;
    if (img[4] !== 2 || img[5] !== 1 || img[6] !== 1) return null;
    if (img.readUInt16LE(16) !== 3 || img.readUInt16LE(18) !== 183) return null;

    const phoff = Number(img.readBigUInt64LE(32));
    const phentsize = img.readUInt16LE(54);
    const phnum = img.readUInt16LE(56);
    if (phentsize !== 56 || phnum === 0 || phnum > 128) return null;

    const segs: LoadSeg[] = [];
    for (let i = 0; i < phnum; i++) {
      const b = phoff + i * phentsize;
      if (img.readUInt32LE(b) !== 1) continue;
      segs.push({
        flags: img.readUInt32LE(b + 4),
        off: Number(img.readBigUInt64LE(b + 8)),
        va: img.readBigUInt64LE(b + 16),
        filesz: Number(img.readBigUInt64LE(b + 32)),
      });
    }

    const vaToOff = (va: bigint, len: number): number => {
      for (const s of segs) {
        if (va >= s.va && va + BigInt(len) <= s.va + BigInt(s.filesz)) {
          return s.off + Number(va - s.va);
        }
      }
      return -1;
    };

    const matches: bigint[] = [];
    for (const s of segs) {
      if ((s.flags & 1) === 0) continue;
      const slice = img.subarray(s.off, s.off + s.filesz);
      let pos = 0;
      while (pos < slice.length) {
        const idx = slice.indexOf(ARM64_PASSWORD_KDF, pos);
        if (idx < 0) break;
        pos = idx + 1;
        const after = slice.subarray(idx + ARM64_PASSWORD_KDF.length, Math.min(idx + 4096, slice.length));
        if (after.indexOf(ARM64_HMAC_KDF) >= 0) {
          matches.push(s.va + BigInt(idx));
        }
      }
    }
    if (matches.length !== 1) return null;

    const sigVA = matches[0];
    const windowSize = 0x200;
    const startVA = sigVA > BigInt(windowSize) ? sigVA - BigInt(windowSize) : 0n;
    const winLen = Number(sigVA - startVA);
    const winOff = vaToOff(startVA, winLen);
    if (winOff < 0) return null;

    const adrpPages = new Map<number, bigint>();
    let q0VA: bigint | null = null;
    let q1VA: bigint | null = null;

    for (let pos = 0; pos + 4 <= winLen; pos += 4) {
      const insn = img.readUInt32LE(winOff + pos);
      const pc = startVA + BigInt(pos);
      if ((insn & 0x9f000000) >>> 0 === 0x90000000) {
        const rd = insn & 0x1f;
        const immlo = (insn >>> 29) & 0x3;
        const immhi = (insn >>> 5) & 0x7ffff;
        let imm = BigInt((immhi << 2) | immlo);
        if ((imm & (1n << 20n)) !== 0n) imm -= 1n << 21n;
        adrpPages.set(rd, (pc & ~0xfffn) + (imm << 12n));
      } else if ((insn & 0xffc00000) >>> 0 === 0x3dc00000) {
        const rt = insn & 0x1f;
        const rn = (insn >>> 5) & 0x1f;
        const imm12 = BigInt(((insn >>> 10) & 0xfff) * 16);
        const page = adrpPages.get(rn);
        if (page !== undefined) {
          if (rt === 0) q0VA = page + imm12;
          else if (rt === 1) q1VA = page + imm12;
        }
      }
    }

    if (q0VA === null || q1VA === null) return null;
    const off0 = vaToOff(q0VA, 16);
    const off1 = vaToOff(q1VA, 16);
    if (off0 < 0 || off1 < 0) return null;
    return Buffer.concat([img.subarray(off0, off0 + 16), img.subarray(off1, off1 + 16)]);
  } catch {
    return null;
  }
}

function findWechatPIDs(): number[] {
  const pids: number[] = [];
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const comm = fs.readFileSync(path.join("/proc", entry, "comm"), "utf8").trim().toLowerCase();
      const cmdline = fs.readFileSync(path.join("/proc", entry, "cmdline"), "utf8").replace(/\0/g, " ").toLowerCase();
      if (
        comm === "wechat" ||
        comm === "weixin" ||
        comm === "wechatappex" ||
        cmdline.includes("/wechat/") ||
        cmdline.includes("wechatappex")
      ) {
        pids.push(Number(entry));
      }
    } catch {}
  }
  pids.sort((a, b) => a - b);
  return pids;
}

function parseMaps(pid: number): Region[] {
  const text = fs.readFileSync(`/proc/${pid}/maps`, "utf8");
  const regions: Region[] = [];
  for (const line of text.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2 || parts[1].length < 2 || parts[1][0] !== "r") continue;
    const dash = parts[0].indexOf("-");
    if (dash < 0) continue;
    const start = BigInt("0x" + parts[0].slice(0, dash));
    const end = BigInt("0x" + parts[0].slice(dash + 1));
    if (end > start) {
      regions.push({ start, end, writable: parts[1][1] === "w" });
    }
  }
  return regions;
}

function findNeedleAddresses(fd: number, regions: Region[], needle: Buffer, limit: number): Set<bigint> {
  const found = new Set<bigint>();
  const overlap = BigInt(needle.length - 1);
  const buf = Buffer.allocUnsafe(CHUNK_SIZE);

  for (const r of regions) {
    for (let off = 0n; off < r.end - r.start; ) {
      const rem = r.end - r.start - off;
      const len = rem > BigInt(CHUNK_SIZE) ? CHUNK_SIZE : Number(rem);
      const n = preadInto(fd, buf, len, r.start + off);
      if (n <= 0) break;
      const slice = buf.subarray(0, n);
      let pos = 0;
      while (pos < slice.length) {
        const idx = slice.indexOf(needle, pos);
        if (idx < 0) break;
        found.add(r.start + off + BigInt(idx));
        if (found.size >= limit) return found;
        pos = idx + 1;
      }
      off += BigInt(len) > overlap ? BigInt(len) - overlap : BigInt(len);
    }
  }
  return found;
}

function searchPlainKeyspecs(chunk: Buffer, onPair: (k: string, s: string) => void): void {
  const total = HEX_PATTERN_LEN + 3;
  for (let i = 0; i + total <= chunk.length; i++) {
    if (chunk[i] !== 0x78 || chunk[i + 1] !== 0x27 || chunk[i + HEX_PATTERN_LEN + 2] !== 0x27) continue;
    let ok = true;
    for (let j = 0; j < HEX_PATTERN_LEN; j++) {
      if (!isHexByte(chunk[i + 2 + j])) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const hex = chunk.subarray(i + 2, i + 2 + HEX_PATTERN_LEN).toString("ascii").toLowerCase();
    onPair(hex.slice(0, 64), hex.slice(64));
    i += total - 1;
  }
}

function searchXORKeyspecs(chunk: Buffer, mask: Buffer, onPair: (k: string, s: string) => void): void {
  const total = HEX_PATTERN_LEN + 3;
  if (mask.length !== 32 || chunk.length < total) return;
  const p0 = 0x78 ^ mask[0];
  const p1 = 0x27 ^ mask[1];
  const pEnd = 0x27 ^ mask[(HEX_PATTERN_LEN + 2) % 32];
  const decoded = Buffer.allocUnsafe(HEX_PATTERN_LEN);

  for (let i = 0; i + total <= chunk.length; i++) {
    if (chunk[i] !== p0 || chunk[i + 1] !== p1 || chunk[i + HEX_PATTERN_LEN + 2] !== pEnd) continue;
    let ok = true;
    for (let j = 0; j < HEX_PATTERN_LEN; j++) {
      const ch = chunk[i + 2 + j] ^ mask[(2 + j) % 32];
      if (!isHexByte(ch)) {
        ok = false;
        break;
      }
      decoded[j] = ch;
    }
    if (!ok) continue;
    const hex = decoded.toString("ascii").toLowerCase();
    onPair(hex.slice(0, 64), hex.slice(64));
    i += total - 1;
  }
}

function extractHexLiterals(data: Buffer, onPair: (k: string, s: string) => void, onMaster: (b: Buffer) => void): void {
  for (let i = 0; i + 2 < data.length; i++) {
    if ((data[i] !== 0x78 && data[i] !== 0x58) || data[i + 1] !== 0x27) continue;
    let runLen = 0;
    while (i + 2 + runLen < data.length && runLen <= 192 && isHexByte(data[i + 2 + runLen])) {
      runLen++;
    }
    if (runLen < 64 || runLen > 192 || i + 2 + runLen >= data.length || data[i + 2 + runLen] !== 0x27) continue;
    const run = data.subarray(i + 2, i + 2 + runLen).toString("ascii").toLowerCase();
    const starts = new Set<number>([0]);
    if (runLen > 96) {
      for (let s = 32; s <= runLen - 64; s += 32) starts.add(s);
      starts.add(runLen - 64);
    }
    for (const s of starts) {
      const keyHex = run.slice(s, s + 64);
      const saltHex = s + 96 <= runLen ? run.slice(s + 64, s + 96) : "";
      onPair(keyHex, saltHex);
      const raw = Buffer.from(keyHex, "hex");
      if (isProbableRawKey(raw)) onMaster(raw);
    }
  }
}

function main() {
  const wechatBin = process.argv[2] || process.env.WECHAT_BIN || "/webox/wechat/opt/wechat/wechat";
  const pids = findWechatPIDs();
  const masks: Buffer[] = [DEFAULT_SQLCIPHER_XOR_MASK_ARM64];
  const dynamicMask = extractSQLCipherMaskFromELF(wechatBin);
  const sqlcipherMaskExtracted = dynamicMask !== null;
  if (dynamicMask && !dynamicMask.equals(DEFAULT_SQLCIPHER_XOR_MASK_ARM64)) {
    masks.unshift(dynamicMask);
  }

  const pairSet = new Set<string>();
  const pairCandidates: [string, string][] = [];
  const masterSet = new Set<string>();
  const masterCandidates: string[] = [];

  const addPair = (keyHex: string, saltHex: string) => {
    const id = `${keyHex}:${saltHex}`;
    if (pairSet.has(id)) return;
    pairSet.add(id);
    pairCandidates.push([keyHex, saltHex]);
  };
  const addMaster = (raw: Buffer) => {
    if (!isProbableRawKey(raw)) return;
    const hex = raw.toString("hex");
    if (masterSet.has(hex)) return;
    masterSet.add(hex);
    masterCandidates.push(hex);
  };

  let readableProcesses = 0;
  let scannedBytes = 0;
  let configCipherBlobs = 0;

  const chunkBuf = Buffer.allocUnsafe(CHUNK_SIZE);
  const nodeBuf = Buffer.allocUnsafe(0x50);
  const slotBuf = Buffer.allocUnsafe(0x20);
  const blobBuf = Buffer.allocUnsafe(CONFIG_BLOB_MAX);
  const nameLenBuf = Buffer.allocUnsafe(8);
  nameLenBuf.writeBigUInt64LE(BigInt(CONFIG_CIPHER_NAME.length), 0);

  for (const pid of pids) {
    let regions: Region[];
    try {
      regions = parseMaps(pid);
    } catch {
      continue;
    }
    const fd = libc.open(Buffer.from(`/proc/${pid}/mem\0`), 0);
    if (fd < 0) continue;
    readableProcesses++;
    try {
      const nameAddrs = findNeedleAddresses(fd, regions, CONFIG_CIPHER_NAME, MAX_NAME_ADDRS);
      const seenConfigPtrs = new Set<bigint>();
      const overlap = BigInt(HEX_PATTERN_LEN + 3);

      for (const r of regions) {
        if (!r.writable) continue;
        for (let off = 0n; off < r.end - r.start; ) {
          const rem = r.end - r.start - off;
          const len = rem > BigInt(CHUNK_SIZE) ? CHUNK_SIZE : Number(rem);
          const n = preadInto(fd, chunkBuf, len, r.start + off);
          if (n <= 0) break;
          scannedBytes += n;
          const slice = chunkBuf.subarray(0, n);

          searchPlainKeyspecs(slice, addPair);
          for (const mask of masks) {
            searchXORKeyspecs(slice, mask, addPair);
          }

          if (nameAddrs.size > 0 && seenConfigPtrs.size < MAX_CONFIG_PTRS) {
            let pos = 8;
            while (pos + 8 <= slice.length) {
              const idx = slice.indexOf(nameLenBuf, pos);
              if (idx < 0) break;
              pos = idx + 8;
              const addr = slice.readBigUInt64LE(idx - 8);
              if (!nameAddrs.has(addr)) continue;
              const pairAddr = r.start + off + BigInt(idx - 8);
              if (pairAddr < 0x10n) continue;
              if (preadInto(fd, nodeBuf, 0x50, pairAddr - 0x10n) < 0x40) continue;
              if (
                nodeBuf.readBigUInt64LE(0x10) !== addr ||
                nodeBuf.readBigUInt64LE(0x18) !== BigInt(CONFIG_CIPHER_NAME.length)
              ) {
                continue;
              }
              for (const ptrOff of [0x28, 0x20]) {
                const cfgPtr = nodeBuf.readBigUInt64LE(ptrOff);
                if (cfgPtr < MIN_USER_ADDR || cfgPtr >= MAX_USER_ADDR) continue;
                if (seenConfigPtrs.has(cfgPtr)) continue;
                if (seenConfigPtrs.size >= MAX_CONFIG_PTRS) break;
                seenConfigPtrs.add(cfgPtr);

                for (const slotOff of [0x10n, 0x88n, 0x90n]) {
                  if (preadInto(fd, slotBuf, 0x20, cfgPtr + slotOff) < 0x18) continue;
                  const dataPtr = slotBuf.readBigUInt64LE(0x08);
                  const dataLen = slotBuf.readBigUInt64LE(0x10);
                  if (
                    dataPtr < MIN_USER_ADDR ||
                    dataPtr >= MAX_USER_ADDR ||
                    dataLen === 0n ||
                    dataLen > BigInt(CONFIG_BLOB_MAX)
                  ) {
                    continue;
                  }
                  const blen = Number(dataLen);
                  if (preadInto(fd, blobBuf, blen, dataPtr) !== blen) continue;
                  configCipherBlobs++;
                  const decoded = xorRepeat(blobBuf.subarray(0, blen), DEFAULT_CONFIG_XOR_MASK);
                  if (decoded.length === KEY_SIZE) addMaster(decoded);
                  extractHexLiterals(decoded, addPair, addMaster);
                }
              }
            }
          }

          off += BigInt(len) > overlap ? BigInt(len) - overlap : BigInt(len);
        }
      }
    } finally {
      libc.close(fd);
    }
  }

  process.stdout.write(
    JSON.stringify({
      pids,
      readableProcesses,
      scannedBytes,
      sqlcipherMaskExtracted,
      configCipherBlobs,
      pairCandidates,
      masterCandidates,
    }) + "\n",
  );
}

main();
