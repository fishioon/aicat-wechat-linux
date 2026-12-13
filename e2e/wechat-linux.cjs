const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const net = require("node:net");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { chromium } = require(process.env.AICAT_PLAYWRIGHT || "playwright");

const binary = path.resolve(process.argv[2]);
const bun = path.resolve(process.argv[3]);
const root = path.resolve(process.argv[4] || "build/wechat-linux-" + Date.now());
fs.mkdirSync(root, { recursive: true, mode: 0o700 });
const home = path.join(root, "home");
fs.mkdirSync(home, { mode: 0o700 });
fs.writeFileSync(path.join(home, "providers.json"), JSON.stringify({ providers: [
  { id: "fixture", name: "Channel fixture", baseUrl: "http://127.0.0.1:1/v1", key: "fixture-key" },
] }), { mode: 0o600 });
fs.writeFileSync(path.join(home, "provider-models.json"), JSON.stringify({
  fixture: { models: [{ id: "fixture" }], syncedAt: new Date().toISOString() },
}));
const statusMessages = JSON.parse(fs.readFileSync("package.json", "utf8")).aicat.statusMessages;

const TOKEN = "webox-fixture-token-7d1f";
const BOT = "wxid_bot";
const PEER = "wxid_peer";
const GROUP = "50261801724@chatroom";
const IMAGE_FILENAME = "完整截图 01.dat";
const IMAGE_BYTES = Buffer.from("opaque WeChat image fixture");
const GIF_BYTES = Buffer.from("R0lGODlhBAADAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACAAAACwAAAAABAADAID/AAAAAP8CA4SPVgAh+QQADAAAACwAAAAABAADAID/AAAAAP8CA4yPVgA7", "base64");
const REPLY_IMAGE = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP2sAAAAASUVORK5CYII=", "base64");
const shared = path.join(root, "webox-shared");
fs.mkdirSync(shared);
fs.writeFileSync(path.join(root, "outside.png"), REPLY_IMAGE);
const webox = {
  token: TOKEN,
  account: BOT,
  session: true,
  sequence: 1788000000000,
  accountQueries: 0,
  userInfoGate: undefined,
  messages: [],
  sends: [],
  media: new Map(),
  mediaReads: [],
  contacts: {
    [PEER]: { remark: "webox.小明", nickname: "Xiao Ming", wechat_id: "xiaoming", avatar_url: "https://example.com/avatar.jpg" },
    [GROUP]: { remark: "webox.项目群", nickname: "项目讨论" },
  },
};
const report = {
  passed: false,
  command: process.argv.join(" "),
  binarySHA256: createHash("sha256").update(fs.readFileSync(binary)).digest("hex"),
  checks: [],
  coverage: "Actual NPM package installed through the headless desktop UI; real Bun channel host, open/close lifecycle, Room storage, Codex app-server protocol fixture and authenticated aicat MCP; Webox replaced by an HTTP protocol fixture. No live WeChat account or real delivery.",
};
const errors = [];
let proc, browser, page, preview, rpcToken, port, run = 0;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const trace = (value) => fs.appendFileSync(path.join(root, "webox-trace.jsonl"), JSON.stringify(value) + "\n");
const check = (name) => { report.checks.push(name); console.log("PASS " + name); };

function add(roomid, from, content, options = {}) {
  webox.sequence += 1000;
  const message = {
    msgid: String(webox.sequence), action: "send", from, tolist: options.tolist ?? [], roomid,
    msgtime: Date.now() - (options.age ?? 0), msgtype: "text", text: { content },
  };
  if (options.image) {
    message.msgtype = "image";
    message.image = options.image;
    delete message.text;
  }
  if (options.replyTo) {
    message.msgtype = "reply";
    message.reply = { title: content, parent: { msgid: options.replyTo, msgtype: "image" } };
    delete message.text;
  }
  webox.messages.push({ sort: webox.sequence, message });
  return message.msgid;
}

function weboxServer() {
  return http.createServer((request, response) => {
    const url = new URL(request.url, "http://fixture");
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", async () => {
      const reply = (status, value) => {
        trace({ method: request.method, path: url.pathname + url.search, status, request: body ? JSON.parse(body) : undefined, response: value });
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(JSON.stringify(value));
      };
      if (request.headers.authorizationtype !== "ilink_bot_token" || !request.headers["x-wechat-uin"] || request.headers.authorization !== "Bearer " + webox.token)
        return reply(401, { error: "Unauthorized" });
      if (url.pathname === "/ilink/bot/media") {
        const room = url.searchParams.get("roomid");
        const file = url.searchParams.get("sdkfileid");
        const account = url.searchParams.get("account_id");
        webox.mediaReads.push({ room, file, account });
        if (!webox.session || account !== webox.account) return reply(409, { error: "Unavailable" });
        if (file?.includes(".preview-")) await pause(6500);
        const data = webox.media.get(room + "/" + file);
        if (!data) return reply(404, { error: "Unavailable" });
        trace({ method: request.method, path: url.pathname + url.search, status: 200, bytes: data.length });
        response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": data.length });
        response.end(data);
        return;
      }
      if (!webox.session) return reply(200, { ret: -14, errcode: -14, messages: [], cursor: "" });
      if (url.pathname === "/ilink/bot/userinfo") {
        webox.accountQueries++;
        await webox.userInfoGate;
        return reply(200, { ret: 0, account_id: webox.account, wechat_id: webox.account });
      }
      if (url.pathname === "/ilink/bot/contacts") {
        const roomid = url.searchParams.get("roomid");
        const contact = webox.contacts[roomid];
        return reply(200, { ret: 0, contacts: contact ? [{ roomid, ...contact }] : [] });
      }
      if (url.pathname === "/ilink/bot/getupdates") {
        const cursor = JSON.parse(body).cursor;
        const after = cursor === "" ? 0 : Number(cursor);
        const deadline = Date.now() + 800;
        let ready = webox.messages.filter((item) => item.sort > after);
        while (!ready.length && Date.now() < deadline && webox.session) {
          await pause(50);
          ready = webox.messages.filter((item) => item.sort > after);
        }
        ready = ready.slice(0, 20);
        return reply(200, { ret: 0, messages: ready.map((item) => item.message), cursor: ready.length ? String(ready.at(-1).sort) : cursor, longpolling_timeout_ms: 800 });
      }
      if (url.pathname === "/ilink/bot/sendmessage") {
        const msgs = JSON.parse(body).msgs;
        assert.equal(msgs.length, 1);
        assert.deepEqual(msgs[0].tolist, []);
        if (msgs[0].msgtype === "file") {
          const { roomid, file: { sdkfileid } } = msgs[0];
          assert.match(sdkfileid, /^outbox\/aicat-[a-zA-Z0-9]+\/回复\.png$/);
          const staged = path.join(shared, "rooms", roomid, sdkfileid);
          assert.deepEqual(fs.readFileSync(staged), REPLY_IMAGE);
          webox.sends.push({ roomid, sdkfileid });
          add(roomid, webox.account, "", { image: { sdkfileid: "inbox/sent.png" } });
          return reply(200, { ret: 0, client_msg_id: msgs[0].msgid });
        }
        assert.equal(msgs[0].msgtype, "text");
        webox.sends.push({ roomid: msgs[0].roomid, text: msgs[0].text.content });
        if (msgs[0].roomid !== GROUP) add(msgs[0].roomid, webox.account, msgs[0].text.content);
        return reply(200, { ret: 0, client_msg_id: msgs[0].msgid });
      }
      return reply(404, { error: "Not Found" });
    });
  });
}

async function wait(fn, label, timeout = 25000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    if (proc && proc.exitCode !== null) throw Error("aicat exited");
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await pause(100);
  }
  throw Error("timeout: " + label + (last ? " (" + last.message + ")" : ""));
}

async function rpc(method, args = []) {
  const response = await fetch(preview + "/rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Aicat-Preview": rpcToken },
    body: JSON.stringify({ method: "Desktop." + method, args }),
  });
  const value = await response.json();
  if (!response.ok) throw Error(value.error);
  return value;
}

const channel = async () => (await rpc("State")).messageChannels["wechat-linux"] ?? {};
const extension = async () => (await rpc("State")).extensions.find((item) => item.id === "wechat-linux");
const rooms = async () => (await rpc("ListRooms")).filter((room) => room.channel === "wechat-linux");
const roomOf = async (conversation, source) => (await rooms()).find((room) => room.conversation === conversation && (!source || room.source === source));
const history = (room) => {
  const file = path.join(home, "rooms", room.id, "context/messages.log");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
};
const codexTrace = () => {
  const file = path.join(root, "codex-trace.jsonl");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
};

async function start() {
  run += 1;
  const previewFile = path.join(root, "preview-url-" + run);
  const log = fs.openSync(path.join(root, "app-" + run + ".log"), "w");
  proc = spawn(binary, ["--home", home], {
    stdio: ["ignore", log, log],
    env: { ...process.env, AICAT_E2E_BACKGROUND: "1", AICAT_E2E_PREVIEW: previewFile, AICAT_E2E_OS_STATE: path.join(root, "os-state.json") },
  });
  fs.closeSync(log);
  await wait(() => fs.existsSync(previewFile), "preview");
  const url = new URL(fs.readFileSync(previewFile, "utf8"));
  preview = url.origin;
  rpcToken = url.searchParams.get("token");
  await wait(() => rpc("State"), "preview RPC ready");
  page = await browser.newPage({ viewport: { width: 1180, height: 900 } });
  page.on("pageerror", (error) => errors.push(error.message));
  await rpc("SetPreferences", [{ language: "zh-Hans", theme: "light" }]);
  await page.goto(url.href);
}

async function stop() {
  await page?.close().catch(() => {});
  const child = proc;
  if (child && child.exitCode === null && child.signalCode === null) {
    const done = new Promise((resolve) => child.once("exit", resolve));
    const timeout = setTimeout(() => child.kill("SIGKILL"), 15000);
    child.kill("SIGTERM");
    try { await done; } finally { clearTimeout(timeout); }
  }
  proc = undefined;
}

async function openExtension() {
  await page.locator("#nav-extensions").click();
  await page.locator("#extensions-all").click();
  await page.locator("#directory-extension-wechat-linux").click();
}

async function main() {
  const server = weboxServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = "http://127.0.0.1:" + server.address().port;
  try {
    const listener = net.createServer();
    await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
    port = listener.address().port;
    await new Promise((resolve) => listener.close(resolve));
    fs.copyFileSync(path.join(__dirname, "fixtures/codex-agent.cjs"), path.join(root, "codex-agent.cjs"));
    const codex = path.join(root, "codex");
    fs.writeFileSync(codex, "#!/bin/sh\nexec '" + bun + "' '" + path.join(root, "codex-agent.cjs") + "' \"$@\"\n", { mode: 0o700 });
    fs.writeFileSync(path.join(root, "os-state.json"), JSON.stringify({ trusted: false, available: false, taken: false }));
    fs.writeFileSync(path.join(home, "aicat.yaml"), JSON.stringify({ gateway: { addr: "127.0.0.1:" + port }, systemProxy: { enabled: false }, extensions: { traffic: { enabled: false } }, messageExecution: { codexBinary: codex } }));
    browser = await chromium.launch({ headless: true, executablePath: process.env.AICAT_CHROMIUM || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" });
    await start();

    await openExtension();
    await rpc("InstallExtensionSource", [{ source: process.env.AICAT_E2E_PLUGIN_REGISTRY + "/package.tgz", version: "" }]);
    await wait(async () => (await extension())?.installed, "install");
    await page.locator("#native-channel-settings").waitFor();
    const settings = page.locator("#native-channel-settings");
    assert.equal(await settings.locator("details #channel-baseUrl").count(), 0);
    assert.equal(await settings.locator("details #channel-token").count(), 0);
    assert(await settings.locator("#channel-baseUrl").isVisible());
    assert(await settings.locator("#channel-token").isVisible());
    assert.equal(await settings.locator("details").getAttribute("open"), null);
    assert.equal(await settings.locator("details #channel-accountId").count(), 1);
    assert.equal(await settings.locator("#channel-accountId").getAttribute("placeholder"), "启用时自动获取");
    assert.equal(await settings.locator("#channel-accountId").getAttribute("required"), null);
    await page.screenshot({ path: path.join(root, "settings-empty.png"), fullPage: true });
    check("installed package shows Webox address and token as required entries; the account ID filled by open sits in collapsed advanced settings and is not required to save");

    const historical = add(PEER, PEER, "一小时前的历史消息", { age: 3600_000 });
    await settings.locator("#channel-baseUrl").fill(baseUrl);
    await settings.locator("#channel-token").fill("wrong-token");
    await settings.locator("#channel-sharedMediaDirectory").fill(shared);
    await settings.locator("form > .acts button").click();
    const credentialFile = path.join(home, "credentials/wechat-linux.json");
    await wait(() => fs.existsSync(credentialFile), "credentials saved");
    await page.getByText("渠道配置已保存，可以启用").first().waitFor();
    assert.equal(fs.statSync(credentialFile).mode & 0o777, 0o600);
    assert(!fs.readFileSync(path.join(home, "aicat.yaml"), "utf8").includes("wrong-token"));
    assert(fs.readFileSync(path.join(home, "aicat.yaml"), "utf8").includes(baseUrl));
    check("saving without the account ID stores the address in aicat.yaml and the token only in a 0600 credentials file");

    await assert.rejects(rpc("SetExtensionEnabled", ["wechat-linux", true]), /Webox Token 无效/);
    webox.session = false;
    await settings.locator("#channel-token").fill(TOKEN);
    await settings.locator("form > .acts button").click();
    await wait(() => JSON.parse(fs.readFileSync(credentialFile, "utf8")).values.token === TOKEN, "token updated");
    assert.equal(await page.getByText("请填写渠道配置").count(), 0);
    await assert.rejects(rpc("SetExtensionEnabled", ["wechat-linux", true]), /微信未登录/);
    assert.equal((await extension()).enabled, false);
    assert(!JSON.stringify((await rpc("ReadExtensionConfig", ["wechat-linux"])).settings ?? {}).includes(BOT));
    check("open failures for a wrong token or a signed-out WeChat keep the channel disabled with readable reasons and no account ID");

    webox.session = true;
    const beforeOpen = webox.accountQueries;
    const configFile = path.join(home, "aicat.yaml");
    const beforeEnable = fs.readFileSync(configFile, "utf8");
    let releaseInfo;
    webox.userInfoGate = new Promise(resolve => { releaseInfo = resolve; });
    try {
      await page.locator("#feature-wechat-linux").click();
      await wait(() => webox.accountQueries > beforeOpen, "open waits for Webox userinfo");
      assert.equal(fs.readFileSync(configFile, "utf8"), beforeEnable);
    } finally {
      releaseInfo();
      webox.userInfoGate = undefined;
    }
    await wait(async () => (await channel()).phase === "connected" && (await extension()).enabled, "connected and enabled");
    assert.equal((await rpc("ReadExtensionConfig", ["wechat-linux"])).settings.accountId, BOT);
    assert.equal(await settings.locator("#channel-accountId").inputValue(), BOT);
    assert.equal((await extension()).enabled, true);
    assert.equal(webox.accountQueries, beforeOpen + 1);
    check("the first open keeps the channel disabled while Webox userinfo is pending, queries once and enables after binding the account");

    const direct = await wait(() => roomOf(PEER), "direct Room");
    await wait(async () => (await roomOf(PEER)).presentation.name === "webox.小明", "full contact remark");
    assert.deepEqual((await roomOf(PEER)).presentation.members[PEER], { name: "Xiao Ming", username: "xiaoming", avatar: "https://example.com/avatar.jpg" });
    const first = history(direct).find((row) => row.msgid === historical);
    assert(first && first.historical === true && first.room_type === "direct");
    assert.equal((await roomOf(PEER)).presentation.kind, "direct");
    assert(!codexTrace().some((row) => row.method === "turn/start"));
    check("existing Webox history enters the Room as historical without starting Agent; the Room name keeps the full WeChat remark");

    await rpc("UpdateRoomSettings", [direct.id, { ...direct.settings, automatic: true, model: "fixture/fixture" }]);
    const hello = add(PEER, PEER, "你好");
    await wait(() => webox.sends.length === 1, "first reply");
    assert.deepEqual(webox.sends[0], { roomid: PEER, text: "自动回复 你好" });
    const call = await wait(() => codexTrace().find((row) => row.kind === "mcp_result" && row.name === "messages_send"), "MCP send result");
    assert(call.ok && call.result.status === "sent" && call.result.result.confirmation === "webox_ui");
    await wait(() => history(direct).some((row) => row.self && row.text.content === "自动回复 你好" && row.from === BOT), "echo");
    await pause(1500);
    assert.equal(webox.sends.length, 1);
    assert(history(direct).some((row) => row.msgid === hello && !row.self && !row.historical));
    const started = codexTrace().find(row => row.method === "thread/start");
    const headers = Object.fromEntries(Object.entries(started.params.config).filter(([key]) => key.startsWith("mcp_servers.aicat.http_headers.")).map(([key,value]) => [key.slice("mcp_servers.aicat.http_headers.".length), value]));
    assert.equal(headers["X-Aicat-Peer"], PEER);
    assert.deepEqual(JSON.parse(Buffer.from(headers["X-Aicat-Peer-Profile"], "base64url")), { name: "Xiao Ming", username: "xiaoming", avatar: "https://example.com/avatar.jpg" });
    fs.writeFileSync(path.join(root, "identity-headers.json"), JSON.stringify(headers, null, 2));
    check("whole chain: Webox message reaches the Room, the chat trigger starts Agent, Agent calls aicat MCP messages_send and the package sends through Webox; the self echo is stored and does not retrigger");

    add(GROUP, "wxid_member", "群里普通消息");
    const group = await wait(() => roomOf(GROUP), "group Room");
    await wait(async () => (await roomOf(GROUP)).presentation.name === "webox.项目群", "full group remark");
    assert.equal(Object.keys((await roomOf(GROUP)).presentation.members ?? {}).length, 0);
    await rpc("UpdateRoomSettings", [group.id, { ...group.settings, automatic: true, model: "fixture/fixture" }]);
    const everyone = add(GROUP, "wxid_member", "@所有人 通知", { tolist: ["notify@all"] });
    const all = await wait(() => history(group).find((row) => row.msgid === everyone), "group-wide mention metadata");
    assert.equal(all.text.content, "@所有人 通知");
    assert(all.mention_status === "parsed" && all.room_type === "group" && !(all.mention_ids ?? []).length);
    const plain = add(GROUP, "wxid_member", "没有 at 的消息");
    const other = add(GROUP, "wxid_member", "@别人", { tolist: ["wxid_other"] });
    await wait(() => [plain, other].every((id) => history(group).some((row) => row.msgid === id)), "group messages");
    await pause(1500);
    assert.equal(webox.sends.length, 1);
    const mentioned = add(GROUP, "wxid_member", "@机器人 ping", { tolist: [BOT, "wxid_other"] });
    await wait(() => webox.sends.length === 2, "group reply");
    assert.deepEqual(webox.sends[1], { roomid: GROUP, text: "自动回复 @机器人 ping" });
    assert.deepEqual(history(group).find((row) => row.msgid === mentioned).mention_ids, [BOT, "wxid_other"]);
    const groupCall = await wait(() => codexTrace().filter((row) => row.kind === "mcp_result" && row.name === "messages_send").at(1), "group send result without echo");
    assert(groupCall.ok && groupCall.result.status === "sent" && groupCall.result.result.confirmation === "webox_ui");
    assert(!history(group).some((row) => row.self));
    check("only a direct account mention triggers the group chat rule, and the reply returns a UI receipt without waiting for a self echo");

    await stop();
    await start();
    await wait(async () => (await channel()).phase === "connected", "reconnected");
    await pause(1500);
    assert.equal(webox.sends.length, 2);
    add(PEER, PEER, "重启之后");
    await wait(() => webox.sends.length === 3, "reply after restart");
    assert.equal(webox.sends[2].text, "自动回复 重启之后");
    check("restart resumes from the saved Webox cursor without replaying messages or repeating sends");

    const fileID = "inbox/" + IMAGE_FILENAME;
    const imageID = add(PEER, PEER, "", { image: { sdkfileid: fileID } });
    const stored = await wait(() => history(direct).find((row) => row.msgid === imageID), "image metadata in Room");
    assert.equal(stored.media_status, "metadata_only");
    assert.equal(typeof stored.image.media_id, "string");
    assert.deepEqual(webox.mediaReads, []);
    assert.equal(webox.sends.length, 3);
    add(PEER, PEER, "看上一张原图");
    await wait(() => webox.sends.length === 4, "image unavailable reply");
    assert.equal(webox.sends.at(-1).text, "原图暂不可用");
    webox.media.set(PEER + "/" + fileID, IMAGE_BYTES);
    add(PEER, PEER, "看上一张原图");
    await wait(() => webox.sends.length === 5, "on-demand image reply");
    assert.equal(webox.sends.at(-1).text, IMAGE_FILENAME + ": " + IMAGE_BYTES.toString());
    const attachment = codexTrace().find((row) => row.name === "messages_get_media" && row.result?.status === "available").result;
    assert.equal(attachment.filename, IMAGE_FILENAME);
    assert.deepEqual(fs.readFileSync(path.join(home, "rooms", direct.id, attachment.path)), IMAGE_BYTES);
    webox.media.clear();
    add(PEER, PEER, "看上一张原图");
    await wait(() => webox.sends.length === 6, "cached image reply");
    assert.equal(webox.sends.at(-1).text, IMAGE_FILENAME + ": " + IMAGE_BYTES.toString());
    assert.deepEqual(webox.mediaReads, [
      { room: PEER, file: fileID, account: BOT }, { room: PEER, file: fileID, account: BOT },
    ]);
    check("bare image enters as metadata; an Agent follow-up fetches Webox bytes on demand with the full filename; a later read reuses the Room attachment and replies via MCP");

    const imageTraceStart = codexTrace().length;
    add(PEER, PEER, "发一张图");
    await wait(() => webox.sends.length === 7, "native image send");
    await wait(() => history(direct).some((row) => row.self && row.msgtype === "image"), "native image echo");
    const imageReceipts = await wait(() => {
      const results = codexTrace().slice(imageTraceStart).filter((row) => row.kind === "mcp_result" && row.name === "messages_send");
      return results.length === 2 && results.map((row) => row.result);
    }, "native image receipts");
    assert.equal(imageReceipts[0].status, "failed");
    assert.equal(imageReceipts[1].result.confirmation, "webox_ui");
    assert.equal(webox.sends.at(-1).roomid, PEER);
    assert.deepEqual(fs.readdirSync(path.join(shared, "rooms", PEER, "outbox")), []);
    assert.deepEqual(fs.readFileSync(path.join(home, "rooms", direct.id, "回复.png")), REPLY_IMAGE);
    check("Agent sends one native image using only the Webox Room outbox path; the target receives a self echo and the host rejects a symlink to an image outside the Room");

    const lateFile = "inbox/1c64ab85b8aa74acc8ee9831f52ad301.preview-1700000000123.jpg";
    const delayed = add(GROUP, "wxid_member", "", { image: { sdkfileid: lateFile } });
    await wait(() => history(group).some((row) => row.msgid === delayed), "delayed group image");
    assert(!webox.mediaReads.some((row) => row.file === lateFile));
    webox.media.set(GROUP + "/" + lateFile, IMAGE_BYTES);
    add(GROUP, "wxid_member", "看上一张原图", { replyTo: delayed, tolist: [BOT] });
    await wait(() => webox.sends.at(-1)?.text === path.basename(lateFile) + ": " + IMAGE_BYTES.toString(), "group reply after a delayed download");
    assert.equal(webox.mediaReads.filter((row) => row.file === lateFile).length, 1);
    check("group image stays passive until an explicit mention, then waits past the previous six-second deadline and replies with the downloaded image");

    const gifFile = "inbox/表情.gif";
    webox.media.set(GROUP + "/" + gifFile, GIF_BYTES);
    const gifID = add(GROUP, "wxid_member", "", { image: { sdkfileid: gifFile } });
    await wait(() => history(group).some((row) => row.msgid === gifID), "group GIF stored");
    const quote = add(GROUP, "wxid_member", "看引用动图", { replyTo: gifID, tolist: [BOT] });
    await wait(() => webox.sends.at(-1)?.text === "已收到 GIF 原件", "quoted GIF reply");
    const gifResult = codexTrace().findLast((row) => row.name === "messages_get_media" && row.result?.filename === "表情.gif").result;
    assert.equal(history(group).find((row) => row.msgid === quote).reply_to, gifID);
    assert.deepEqual(fs.readFileSync(path.join(home, "rooms", group.id, gifResult.path)), GIF_BYTES);
    assert(!("frames" in gifResult));
    check("Agent receives the parent reference, retrieves the exact GIF bytes and explicitly replies");

    await openExtension();
    webox.session = false;
    await wait(async () => (await channel()).error === "WECHAT_SESSION_UNAVAILABLE", "session error");
    await wait(async () => (await page.locator("#wechat-linux-status").innerText()).includes(statusMessages["zh-Hans"].WECHAT_SESSION_UNAVAILABLE), "status text");
    await page.screenshot({ path: path.join(root, "session-unavailable.png"), fullPage: true });
    webox.account = "wxid_second";
    webox.session = true;
    await wait(async () => (await channel()).error === "WECHAT_ACCOUNT_CHANGED", "account changed");
    const blocked = add(PEER, PEER, "换号后的消息");
    await pause(1500);
    assert(!history(await roomOf(PEER, direct.source)).some((row) => row.msgid === blocked));
    check("a signed-out WeChat shows the package status message; after Webox switches accounts the channel stops reading with an account-changed error");

    await stop();
    await start();
    await openExtension();
    await wait(async () => (await channel()).error?.includes("WECHAT_ACCOUNT_CHANGED"), "restored account mismatch");
    assert.equal((await extension()).enabled, true);
    assert.equal((await rpc("ReadExtensionConfig", ["wechat-linux"])).settings.accountId, BOT);
    assert(!(await rooms()).some((room) => room.conversation === PEER && room.source !== direct.source));
    check("background reopen keeps the saved account and creates no Room for the newly logged-in Webox account");

    await page.locator("#feature-wechat-linux").click();
    await wait(async () => !(await extension()).enabled, "disabled");
    await page.locator("#feature-wechat-linux").click();
    await wait(async () => (await channel()).phase === "connected", "reenabled");
    assert.equal((await rpc("ReadExtensionConfig", ["wechat-linux"])).settings.accountId, "wxid_second");
    const second = await wait(async () => (await rooms()).find((room) => room.conversation === PEER && room.source !== direct.source), "new account Room");
    await wait(() => history(second).some((row) => row.msgid === blocked), "new account history includes the second page");
    assert(await roomOf(PEER, direct.source));
    check("re-enabling binds the new Webox account through open; its messages go to a separate Room and the old account's Room stays intact");

    for (const file of [path.join(home, "aicat.yaml"), ...fs.readdirSync(root).filter((name) => name.startsWith("app-")).map((name) => path.join(root, name)), path.join(home, "logs/aicat.log")])
      assert(!fs.readFileSync(file, "utf8").includes(TOKEN), file);
    assert(!JSON.stringify(await rpc("State")).includes(TOKEN));
    assert.deepEqual(errors, []);
    check("the Webox token never appears in aicat.yaml, logs or UI state");
    report.sends = webox.sends;
    report.passed = true;
  } finally {
    await stop();
    await browser?.close();
    server.close();
    fs.writeFileSync(path.join(root, "report.json"), JSON.stringify(report, null, 2) + "\n");
    console.log(root);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
