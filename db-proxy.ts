export type QueryParam = string | number | bigint;

function encodeParam(value: QueryParam): unknown {
  if (typeof value === "bigint") return { $i64: value.toString() };
  return value;
}

function decodeValue(value: unknown): unknown {
  if (value && typeof value === "object") {
    const obj = value as { $i64?: unknown; $b64?: unknown };
    if (typeof obj.$i64 === "string") return BigInt(obj.$i64);
    if (typeof obj.$b64 === "string") return Buffer.from(obj.$b64, "base64");
  }
  return value;
}

function decodeRow<T>(row: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = decodeValue(value);
  }
  return out as T;
}

export class DBProxyClient {
  constructor(
    private readonly socketPath: string,
    private readonly resolvePath: (hostPath: string) => string,
  ) {}

  async waitReady(signal?: AbortSignal, timeoutMs = 15000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      try {
        const res = await fetch("http://localhost/health", { unix: this.socketPath, signal });
        if (res.ok) return;
      } catch {
        signal?.throwIfAborted();
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
    throw Error("DB_PROXY_UNAVAILABLE");
  }

  async query<T = Record<string, unknown>>(
    hostDBPath: string,
    keyHex: string,
    sql: string,
    params: QueryParam[] = [],
  ): Promise<T[]> {
    const res = await fetch("http://localhost/query", {
      unix: this.socketPath,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        db: this.resolvePath(hostDBPath),
        key: keyHex,
        sql,
        params: params.map(encodeParam),
      }),
    });
    const payload = (await res.json()) as { rows?: Record<string, unknown>[]; error?: string };
    if (!res.ok) {
      throw Error(payload.error || `DB_PROXY_HTTP_${res.status}`);
    }
    return (payload.rows ?? []).map((row) => decodeRow<T>(row));
  }

  async queryOne<T = Record<string, unknown>>(
    hostDBPath: string,
    keyHex: string,
    sql: string,
    params: QueryParam[] = [],
  ): Promise<T | null> {
    const rows = await this.query<T>(hostDBPath, keyHex, sql, params);
    return rows.length > 0 ? rows[0] : null;
  }
}
