import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";

const portFile = process.env.AICAT_PORT_FILE;
const hostToken = process.env.AICAT_TOKEN;
if (!portFile || !hostToken) throw Error("AICAT_HOST_REQUIRED");

type Session = {
  endpoint: string;
  token: string;
  upstream: string;
  desktop: boolean;
  direct: RegExp | null;
  group: RegExp | null;
};

let active: Session | undefined;
const fail = (error: string, status: number) => Response.json({ error }, { status });

function authorized(request: Request, token: string) {
  const expected = Buffer.from("Bearer " + token);
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function pattern(value: unknown) {
  if (typeof value !== "string" || value.length > 256 || /[\0\r\n]/.test(value)) throw Error();
  return value.trim() ? new RegExp(value.trim()) : null;
}

function matches(rule: RegExp | null, remark: unknown) {
  return !!rule && typeof remark === "string" && !!remark.trim() && rule.test(remark);
}

async function connect(request: Request) {
  const { username, password, config } = (await request.json()) as {
    username: string;
    password: string;
    config: Record<string, unknown>;
  };
  if (typeof config?.endpoint !== "string" || !URL.canParse(config.endpoint))
    return fail("微信服务地址无效", 400);
  const url = new URL(config.endpoint);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" && !(local && url.protocol === "http:"))
  ) {
    return fail("远程微信服务必须使用 HTTPS，地址中不能包含凭据、查询参数或片段", 400);
  }
  const endpoint = url.href.replace(/\/+$/, "");
  let direct, group;
  try {
    direct = pattern(config.direct_remark_pattern ?? "");
    group = pattern(config.group_remark_pattern ?? "^ai\\.");
  } catch {
    return fail("备注正则无效", 400);
  }
  const reply = await fetch(endpoint + "/v1/connect", {
    method: "POST",
    redirect: "error",
    signal: request.signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  if (!reply.ok && reply.status !== 503) return reply;
  const info = (await reply.json()) as {
    channel_id: string;
    username: string;
    account_id: string;
    capabilities: string[];
    token: string;
    url?: string;
  };
  if (!reply.ok) {
    if (info.url) {
      const login = new URL(info.url, endpoint);
      if (login.origin !== url.origin) return fail("微信登录地址无效", 502);
      info.url = login.href;
    }
    return Response.json(info, { status: reply.status });
  }
  if (info.channel_id !== "wechat" || info.username !== username || !info.account_id || !info.token) {
    return fail("微信服务或账号不匹配", 409);
  }
  if (!info.capabilities?.includes("room_remarks")) return fail("请升级微信容器以提供会话备注", 409);
  const desktop = info.url === "/v1/desktop";
  if (!desktop) delete info.url;
  active = { endpoint, token: randomBytes(24).toString("hex"), upstream: info.token, desktop, direct, group };
  return Response.json({ ...info, token: active.token });
}

async function handle(request: Request, session: Session) {
  const url = new URL(request.url);
  const route = request.method + " " + url.pathname;
  const upstream = (path: string, body?: BodyInit) => {
    const headers = new Headers({ Authorization: "Bearer " + session.upstream });
    if (body) {
      for (const key of ["content-type", "content-disposition"]) {
        const value = request.headers.get(key);
        if (value) headers.set(key, value);
      }
    }
    return fetch(session.endpoint + path, {
      method: body === undefined ? "GET" : "POST",
      body,
      headers,
      redirect: "error",
      signal: request.signal,
    });
  };
  if (route === "POST /v1/desktop" && session.desktop) {
    const reply = await upstream("/v1/desktop", "");
    if (!reply.ok) return fail("微信网页暂时无法打开", reply.status);
    const { url: link } = await reply.json() as { url?: string };
    if (!link) return fail("微信网页地址无效", 502);
    const target = new URL(link, session.endpoint);
    if (target.origin !== new URL(session.endpoint).origin || target.username || target.password)
      return fail("微信网页地址无效", 502);
    return Response.json({ url: target.href }, { headers: { "Cache-Control": "no-store" } });
  }
  if (route === "GET /v1/messages") {
    const reply = await upstream(url.pathname + url.search);
    if (!reply.ok) return reply;
    const { cursor, messages, room_remarks } = (await reply.json()) as {
      cursor: string;
      messages: { roomid: string }[];
      room_remarks?: Record<string, string>;
    };
    if (messages.some(({ roomid }) => !room_remarks || !Object.hasOwn(room_remarks, roomid))) {
      return fail("微信服务未返回会话备注", 502);
    }
    const accepted = messages.filter(({ roomid }) => {
      const remark = room_remarks?.[roomid];
      if (roomid.endsWith("@chatroom")) return matches(session.group, remark);
      return !session.direct || matches(session.direct, remark);
    });
    return Response.json({ cursor, messages: accepted });
  }
  if (route === "POST /v1/messages") {
    const message = (await request.json()) as { roomid: string; expected_remark?: string };
    if (!message.roomid) return fail("INVALID_REQUEST", 400);
    if (message.roomid.endsWith("@chatroom")) {
      const reply = await upstream("/v1/room?roomid=" + encodeURIComponent(message.roomid));
      if (!reply.ok) return reply;
      const room = (await reply.json()) as { id: string; remark?: string };
      if (room.id !== message.roomid || !matches(session.group, room.remark)) {
        return fail("群备注不符合渠道规则", 422);
      }
      message.expected_remark = room.remark;
    }
    return upstream(url.pathname, JSON.stringify(message));
  }
  if (route === "GET /v1/room" || route === "GET /v1/media") return upstream(url.pathname + url.search);
  if (route === "POST /v1/media" && request.body) return upstream(url.pathname, request.body);
  return fail("NOT_FOUND", 404);
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 120,
  maxRequestBodySize: 32 * 1024 * 1024 + 65536,
  async fetch(request) {
    try {
      if (request.method === "POST" && new URL(request.url).pathname === "/v1/connect") {
        if (!authorized(request, hostToken)) return fail("SERVICE_UNAUTHORIZED", 401);
        return await connect(request);
      }
      if (!active || !authorized(request, active.token)) return fail("SERVICE_UNAUTHORIZED", 401);
      return await handle(request, active);
    } catch {
      return fail("微信服务请求失败", 502);
    }
  },
});

fs.writeFileSync(portFile + ".next", `http://127.0.0.1:${server.port}\n`, { mode: 0o600 });
fs.renameSync(portFile + ".next", portFile);
