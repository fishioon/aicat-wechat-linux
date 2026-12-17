import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { GuestScanOutput } from "./key-store";

export type ContainerOptions = {
  name?: string;
  image?: string;
  stateDirectory: string;
  vncPort?: number;
  memory?: string;
  cpus?: number;
  containerBin?: string;
  guestDirectory?: string;
};

export type SendUIItem =
  | { kind: "text"; text: string }
  | { kind: "image"; containerPath: string; contentType: string }
  | { kind: "file"; containerPath: string };

export type SendUIPayload = {
  action: "send" | "open-chat" | "main-window";
  searchTerm?: string;
  items?: SendUIItem[];
  dryRun?: boolean;
};

const DEFAULT_NAME = "aicat-wechat-linux";
const DEFAULT_IMAGE = "aicat-wechat-linux:dev";
const DEFAULT_VNC_PORT = 6080;
const GUEST_STATE = "/webox/state";
const GUEST_DB_SOCKET = "/webox/runtime/db.sock";

function socketPath(stateDirectory: string, name: string): string {
  const uid = process.getuid!();
  const dir = `/private/tmp/aicat-wx-${uid}`;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o777) !== 0o700) throw Error("DB_PROXY_SOCKET_UNSAFE");
  const id = createHash("sha256").update(stateDirectory).update("\0").update(name).digest("hex").slice(0, 32);
  return path.join(dir, id + ".sock");
}

function imageReference(image: string): string {
  const first = image.split("/")[0];
  if (!image.includes("/")) image = "docker.io/library/" + image;
  else if (!first.includes(".") && !first.includes(":") && first !== "localhost") image = "docker.io/" + image;
  return image.slice(image.lastIndexOf("/") + 1).includes(":") ? image : image + ":latest";
}

function sameDirectory(source: string, expected: string): boolean {
  if (source === expected) return true;
  try {
    return fs.realpathSync(source) === fs.realpathSync(expected);
  } catch {
    return false;
  }
}

function resolveContainerBin(explicit?: string): string {
  if (explicit?.trim()) return explicit.trim();
  const envBin = process.env.AICAT_CONTAINER_BIN?.trim();
  if (envBin) return envBin;
  for (const candidate of ["/opt/homebrew/bin/container", "/usr/local/bin/container", "container"]) {
    if (candidate === "container" || fs.existsSync(candidate)) return candidate;
  }
  return "container";
}

function defaultGuestDirectory(): string {
  return fileURLToPath(new URL("./guest", import.meta.url));
}

function resolveHostHome(stateDirectory: string): string {
  const explicit = process.env.AICAT_HOST_HOME?.trim();
  if (explicit) return explicit;
  const marker = `${path.sep}.aicat${path.sep}`;
  const idx = stateDirectory.indexOf(marker);
  if (idx > 0) return stateDirectory.slice(0, idx);
  return process.env.HOME || "/";
}

export class WechatContainer {
  readonly name: string;
  readonly image: string;
  readonly stateDirectory: string;
  readonly homeDirectory: string;
  readonly outboxDirectory: string;
  readonly scriptsDirectory: string;
  readonly vncPort: number;
  readonly vncUrl: string;
  readonly dbSocketPath: string;
  private readonly memory: string;
  private readonly cpus: number;
  private readonly bin: string;
  private readonly guestDirectory: string;
  private readonly hostHome: string;

  constructor(options: ContainerOptions) {
    this.name = options.name?.trim() || DEFAULT_NAME;
    this.image = options.image?.trim() || DEFAULT_IMAGE;
    this.stateDirectory = path.resolve(options.stateDirectory);
    this.homeDirectory = path.join(this.stateDirectory, "home");
    this.outboxDirectory = path.join(this.stateDirectory, "shared", "outbox");
    this.scriptsDirectory = path.join(this.stateDirectory, "wx-scripts");
    this.vncPort = options.vncPort ?? DEFAULT_VNC_PORT;
    this.vncUrl = `http://127.0.0.1:${this.vncPort}/vnc.html?autoconnect=1&resize=scale`;
    this.dbSocketPath = socketPath(this.stateDirectory, this.name);
    this.memory = options.memory?.trim() || "2G";
    this.cpus = options.cpus ?? 2;
    this.bin = resolveContainerBin(options.containerBin);
    this.guestDirectory = options.guestDirectory
      ? path.resolve(options.guestDirectory)
      : defaultGuestDirectory();
    this.hostHome = resolveHostHome(this.stateDirectory);
  }

  private async runCLI(
    args: string[],
    options?: { stdin?: string; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    options?.signal?.throwIfAborted();
    if (!Bun.which(this.bin)) throw Error("CONTAINER_INSPECT_FAILED");
    const proc = Bun.spawn([this.bin, ...args], {
      env: { ...process.env, HOME: this.hostHome },
      stdin: options?.stdin !== undefined ? new TextEncoder().encode(options.stdin) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    const timeoutMs = options?.timeoutMs ?? 60000;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, timeoutMs);

    const onAbort = () => proc.kill();
    options?.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      if (timedOut) throw Error("CONTAINER_COMMAND_TIMEOUT");
      if (options?.signal?.aborted) throw Error("ABORTED");
      return { code, stdout, stderr };
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onAbort);
    }
  }

  async inspectStatus(signal?: AbortSignal): Promise<"running" | "stopped" | "absent"> {
    if (this.name.startsWith("-")) throw Error("CONTAINER_CONFIG_MISMATCH");
    const res = await this.runCLI(["inspect", this.name], { signal, timeoutMs: 10000 });
    if (res.code !== 0) {
      if (res.code === 1 && res.stderr.trim() === `Error: container not found: ${this.name}`) return "absent";
      throw Error("CONTAINER_INSPECT_FAILED");
    }

    let parsed;
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      throw Error("CONTAINER_INSPECT_FAILED");
    }
    if (Array.isArray(parsed) && parsed.length !== 1) throw Error("CONTAINER_INSPECT_FAILED");
    const item = Array.isArray(parsed) ? parsed[0] : parsed;
    const status = item?.status?.state ?? item?.state?.status ?? item?.status;
    if (status !== "running" && status !== "stopped") throw Error("CONTAINER_INSPECT_FAILED");

    const config = item.configuration;
    const mount = Array.isArray(config?.mounts)
      ? config.mounts.find((m: { destination?: string }) => m?.destination === GUEST_STATE)
      : undefined;
    const port = Array.isArray(config?.publishedPorts)
      ? config.publishedPorts.find((p: { containerPort?: number }) => p?.containerPort === DEFAULT_VNC_PORT)
      : undefined;
    const dbSocket = Array.isArray(config?.publishedSockets)
      ? config.publishedSockets.find((s: { containerPath?: string }) => s?.containerPath === GUEST_DB_SOCKET)
      : undefined;
    if (
      item.id !== this.name ||
      typeof config?.image?.reference !== "string" ||
      imageReference(config.image.reference) !== imageReference(this.image) ||
      typeof mount?.source !== "string" ||
      !sameDirectory(mount.source, this.stateDirectory) ||
      port?.hostPort !== this.vncPort ||
      port.hostAddress !== "127.0.0.1" ||
      port.proto !== "tcp" ||
      typeof dbSocket?.hostPath !== "string" ||
      !sameDirectory(path.dirname(dbSocket.hostPath), path.dirname(this.dbSocketPath)) ||
      path.basename(dbSocket.hostPath) !== path.basename(this.dbSocketPath)
    ) {
      throw Error("CONTAINER_CONFIG_MISMATCH");
    }
    return status;
  }

  private syncGuestScripts(): void {
    fs.mkdirSync(this.scriptsDirectory, { recursive: true, mode: 0o700 });
    for (const name of ["wx-key.ts", "wx-send.ts", "wx-db-proxy.ts"]) {
      const src = path.join(this.guestDirectory, name);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(this.scriptsDirectory, name));
      }
    }
  }

  containerHomePath(hostPath: string): string {
    const rel = path.relative(this.homeDirectory, hostPath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw Error("INVALID_CONTAINER_PATH");
    }
    return path.posix.join("/webox/state/home", ...rel.split(path.sep));
  }

  async ensureStarted(signal?: AbortSignal): Promise<void> {
    const status = await this.inspectStatus(signal);
    fs.mkdirSync(this.homeDirectory, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.outboxDirectory, { recursive: true, mode: 0o700 });
    this.syncGuestScripts();

    if (status === "running") return;

    if (status === "stopped") {
      const started = await this.runCLI(["start", this.name], { signal, timeoutMs: 30000 });
      if (started.code !== 0) throw Error("CONTAINER_START_FAILED");
      return;
    }

    const args = [
      "run",
      "-d",
      "--name",
      this.name,
      "-m",
      this.memory,
      "-c",
      String(this.cpus),
      "-p",
      `127.0.0.1:${this.vncPort}:${DEFAULT_VNC_PORT}`,
      "--publish-socket",
      `${this.dbSocketPath}:${GUEST_DB_SOCKET}`,
      "-v",
      `${this.stateDirectory}:${GUEST_STATE}`,
      this.image,
    ];
    const res = await this.runCLI(args, { signal, timeoutMs: 60000 });
    if (res.code !== 0) throw Error("CONTAINER_START_FAILED");
  }

  async stop(signal?: AbortSignal): Promise<void> {
    const status = await this.inspectStatus(signal);
    if (status === "running") {
      const stopped = await this.runCLI(["stop", this.name], { signal, timeoutMs: 20000 });
      if (stopped.code !== 0) throw Error("CONTAINER_STOP_FAILED");
    }
  }

  async exec(
    command: string[],
    options?: { stdin?: string; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const args = options?.stdin !== undefined ? ["exec", "-i", this.name, ...command] : ["exec", this.name, ...command];
    return this.runCLI(args, options);
  }

  async scanKeys(signal?: AbortSignal): Promise<GuestScanOutput> {
    this.syncGuestScripts();
    const res = await this.exec(["bun", "run", "/webox/state/wx-scripts/wx-key.ts"], { signal, timeoutMs: 45000 });
    if (res.code !== 0) {
      throw Error(`KEY_SCAN_FAILED:${res.stderr.trim()}`);
    }
    return JSON.parse(res.stdout) as GuestScanOutput;
  }

  async isMainWindowReady(signal?: AbortSignal): Promise<boolean> {
    this.syncGuestScripts();
    const res = await this.exec(["bun", "run", "/webox/state/wx-scripts/wx-send.ts"], {
      stdin: JSON.stringify({ action: "main-window" } satisfies SendUIPayload),
      signal,
      timeoutMs: 8000,
    });
    if (res.code !== 0) return false;
    try {
      const parsed = JSON.parse(res.stdout);
      return Boolean(parsed?.ready);
    } catch {
      return false;
    }
  }

  async sendUI(searchTerm: string, items: SendUIItem[], signal?: AbortSignal): Promise<void> {
    this.syncGuestScripts();
    const payload: SendUIPayload = {
      action: "send",
      searchTerm,
      items,
      dryRun: process.env.WEBOX_UI_SEND_DRY_RUN === "1",
    };
    const res = await this.exec(["bun", "run", "/webox/state/wx-scripts/wx-send.ts"], {
      stdin: JSON.stringify(payload),
      signal,
      timeoutMs: 85000,
    });
    if (res.code !== 0) {
      throw Error(`UI_SEND_FAILED:${res.stderr.trim() || res.stdout.trim()}`);
    }
  }

  async openChat(searchTerm: string, signal?: AbortSignal): Promise<void> {
    this.syncGuestScripts();
    const payload: SendUIPayload = { action: "open-chat", searchTerm };
    const res = await this.exec(["bun", "run", "/webox/state/wx-scripts/wx-send.ts"], {
      stdin: JSON.stringify(payload),
      signal,
      timeoutMs: 25000,
    });
    if (res.code !== 0) {
      throw Error(`UI_OPEN_CHAT_FAILED:${res.stderr.trim() || res.stdout.trim()}`);
    }
  }
}
