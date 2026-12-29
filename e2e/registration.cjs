const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const [, , binary, output, aicat] = process.argv;
if (!binary || !output || !aicat || fs.existsSync(output)) {
  throw Error("注册检查需要新的输出目录");
}
const { runE2E } = require(path.join(aicat, "e2e/lib/harness.cjs"));
const username = "login-alias";
const id = "channel@wechat:wxid_fixture";
const token = crypto.randomBytes(32).toString("hex");

const { execFileSync } = require("node:child_process");
const managed = process.argv[5] === "managed";
const remarks = { p: "vip.7", other: "", "g@chatroom": "team.dev", "public@chatroom": "" };
const sent = [],
  connections = [],
  cursors = [];
let batch = 1;
let pages = 0;
runE2E(
  {
    scenario: "wechat-linux-registration",
    autoLaunch: false,
    async upstream(req, res) {
      const url = new URL(req.url, "http://fixture");
      if (url.pathname !== "/v1/connect" && req.headers.authorization !== "Bearer session")
        return res.writeHead(401).end();
      if (req.method === "POST" && url.pathname === "/v1/desktop") {
        return res.end(JSON.stringify({ url: "/login#viewer-" + ++pages }));
      }
      if (url.pathname === "/v1/room") {
        const id = url.searchParams.get("roomid");
        return res.end(
          JSON.stringify({
            id,
            type: id.endsWith("@chatroom") ? "group" : "direct",
            name: remarks[id] || "team.public",
            remark: remarks[id],
            members: [],
          }),
        );
      }
      if (req.method === "GET" && url.pathname === "/v1/messages") {
        await new Promise((resolve) => setTimeout(resolve, 150));
        const cursor = url.searchParams.get("cursor") || "0";
        cursors.push(cursor);
        const rooms =
          cursor === String(batch)
            ? []
            : batch === 1
              ? Object.keys(remarks)
              : batch === 2
                ? ["p", "public@chatroom"]
                : ["other", "public@chatroom"];
        const messages = rooms.map((roomid) => ({
          roomid,
          msgid: roomid + batch,
          from: "p",
          msgtime: Date.now(),
          msgtype: "text",
          text: { content: "hello" },
        }));
        return res.end(JSON.stringify({ cursor: String(batch), messages, room_remarks: remarks }));
      }
      let body = "";
      for await (const chunk of req) body += chunk;
      const input = JSON.parse(body);
      if (url.pathname === "/v1/messages") {
        sent.push(input);
        return res.end("{}");
      }
      if (req.method !== "POST" || req.url !== "/v1/connect") return res.writeHead(404).end();
      if (input.password !== token || "username" in input) return res.writeHead(401).end();
      connections.push(Object.keys(input).sort());
      return res.end(
        JSON.stringify({
          channel_id: "wechat",
          username,
          name: "微信",
          token: "session",
          url: "/v1/desktop",
          account_id: "wxid_fixture",
          capabilities: ["rooms", "send", "media", "room_remarks"],
        }),
      );
    },
    config:
      "roomDefaults:\n  agent: codex\n  automatic: false\nsystemProxy:\n  enabled: false\nextensions:\n  codex:\n    defaultModel: fixture/room-a\n  traffic:\n    enabled: false\n",
  },
  async ({ home, root, fixturePort, page, rpc, check, wait, shot, stop, launch }) => {
    if (managed) {
      const fixtures = path.join(aicat, "e2e/fixtures");
      const providers = require(path.join(fixtures, "room-provider.cjs")).seedRoomProvider(home);
      fs.appendFileSync(path.join(home, "aicat.yaml"), "providers: " + JSON.stringify(providers) + "\n");
      const codex = require(path.join(fixtures, "codex-launcher.cjs")).installCodex(root);
      fs.copyFileSync(path.join(fixtures, "codex-agent.cjs"), path.join(root, "codex-agent.cjs"));
      const {startWithCodex}=require(path.join(fixtures,"codex-launcher.cjs"));
      await startWithCodex(root,extraEnv=>launch({extraEnv}),rpc,codex);
    } else {
      await launch();
    }
    page.setDefaultTimeout(7000);
    const credentials = path.join(
      home,
      "credentials",
      "accounts",
      "wechat",
      crypto.createHash("sha256").update("wxid_fixture").digest("hex") + ".json",
    );
    const address = "http://127.0.0.1:" + fixturePort;
    const channel = async () => (await rpc("State")).messageChannels?.[id];
    const verifyStored = async () => {
      const state = await rpc("State");
      const ext = state.extensions.find((item) => item.id === id);
      assert(ext && !ext.enabled && !ext.enabling);
      assert.equal(state.messageChannels[id].configured, true);
      assert.equal(state.messageChannels[id].accountId, "wxid_fixture");
      assert.equal(state.messageChannels[id].endpoint, managed ? undefined : address);
      assert.equal(fs.statSync(credentials).mode & 0o777, 0o600);
      assert(fs.readFileSync(credentials, "utf8").includes(token));
      assert(!JSON.stringify(state).includes(token));
      assert(!fs.readFileSync(path.join(home, "aicat.yaml"), "utf8").includes(token));
    };
    assert.equal(await channel(), undefined);
    assert(!fs.existsSync(credentials));
    check("全新 AICat Home 中没有 Linux 微信渠道和凭据");
    await page.locator("#nav-extensions").click();
    if (managed) {
      const [pkg] = JSON.parse(
        execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", root]),
      );
      await rpc("InstallExtensionSource", { source: path.join(root, pkg.filename) });
      await page.locator("#extension-wechat-linux").click();
      await page.locator("#add-account").click();
      assert.equal(await page.locator("#channel-username").count(),0);
      await page.locator("#channel-endpoint").fill(address);
      await page.locator("#channel-password").fill(token);
      assert.equal(await page.locator("#channel-group_remark_pattern").count(), 0);
      await page.locator("#native-channel-settings button.primary").click();
      await page.locator('[data-account="' + id + '"]').waitFor();
      await page.locator("#native-channel-settings summary").click();
      const direct = page.locator("#channel-direct_remark_pattern");
      const group = page.locator("#channel-group_remark_pattern");
      assert.equal(await direct.count(), 0);
      assert.equal(await group.inputValue(), "^ai\\.");
      await group.fill("[");
      assert.equal(await group.evaluate((input) => input.checkValidity()), false);
      await group.fill("^(team|lab)\\.");
      await shot("managed");
      await page.locator("#native-channel-settings button.primary").click();
      await wait(
        async () =>
          (await rpc("ReadExtensionConfig", id)).settings?.group_remark_pattern === "^(team|lab)\\.",
      );
      check("实际安装托管插件，添加账号后显示默认正则、检查语法并保存自定义规则");
      await stop();
      await launch();
      assert(!(await channel()).endpoint);
      assert.equal((await channel()).accountId, "wxid_fixture");
      await assert.rejects(
        rpc("ConfigureMessageChannel", id, { values: { endpoint: address + "/changed" } }),
        /服务 Token/,
      );
      check("编辑服务地址必须重新输入凭据");
      await rpc("SetExtensionEnabled", id, true);
      await wait(async () => cursors.includes("1"));
      await page.locator("#nav-extensions").click();
      await page.locator("#extension-wechat-linux").click();
      const opened = [];
      await page.route("**/rpc", route => {
        const { method, args } = route.request().postDataJSON();
        if (method !== "Desktop.OpenLink") return route.continue();
        opened.push(args[0]);
        return route.fulfill({ json: null });
      });
      const web = page.locator('[data-account="' + id + '"] .open-web');
      await web.waitFor();
      assert.equal(pages, 0);
      assert.equal(await group.inputValue(), "^(team|lab)\\.");
      assert(await group.isDisabled());
      await shot("managed-connected");
      await page.setViewportSize({ width: 860, height: 800 });
      assert(await web.evaluate(el => el.getBoundingClientRect().right <= window.innerWidth));
      await shot("managed-connected-narrow");
      await web.click();
      await wait(() => opened.length === 1);
      assert.deepEqual(opened, [address + "/login#viewer-1"]);
      assert(!JSON.stringify(await channel()).includes("viewer-"));
      check("托管插件按账号转交网页授权，浏览器仅收到容器一次性地址");
      const rooms = await rpc("ListRooms");
      assert.deepEqual(rooms.map((r) => r.conversation).sort(), Object.keys(remarks).sort());
      assert(connections.length >= 2 && connections.every((keys) => keys.join(",") === "password"));
      check("容器只收到服务 Token，所有私聊和群聊都进入 Room");
      const directRoom = rooms.find((r) => r.conversation === "p");
      await rpc("UpdateRoomSettings", directRoom.id, { model: "fixture/room-a" });
      const directSwitch = page.locator("#account-direct-automatic");
      await directSwitch.click();
      await wait(async () => (await rpc("ReadRoomByID", directRoom.id)).settings.automatic);
      assert(!(await channel()).triggerDefaults.group.automatic);
      batch = 2;
      await wait(() => sent.length === 1, 20000);
      assert.equal(sent[0].roomid, "p");
      assert.equal(sent[0].text.content, "MCP reply p2");
      check("启用账号私聊后，单独设过模型的 Room 继承触发规则，模拟服务收到正确的 MCP 回复");
      await directSwitch.click();
      await wait(async () => !(await rpc("ReadRoomByID", directRoom.id)).settings.automatic);
      batch = 3;
      await wait(() => cursors.includes("3"));
      assert.equal((await rpc("ListRooms")).length, Object.keys(remarks).length);
      await rpc("SetExtensionEnabled", id, false);
      cursors.length = 0;
      await rpc("SetExtensionEnabled", id, true);
      await wait(() => cursors.length);
      assert.equal(cursors[0], "3");
      assert.equal(sent.length, 1);
      check("关闭账号私聊后，无备注消息仍推进游标，重连不补发");
      await rpc("SetExtensionEnabled", id, false);
      const existing=await rpc("RegisterHTTPChannel", "", "", address, token);
      assert(existing.existing && existing.id === id);
      assert.equal((await rpc("ReadExtensionConfig",id)).settings.group_remark_pattern,"^(team|lab)\\.");
      check("重复接入同一 HTTP 账号保留原插件及发送规则");
    } else {
      await page.locator("#extensions-all").click();
      await page.locator("#channel-package-add").click();
      await page.getByText("接入 HTTP 消息源", { exact: true }).click();
      await page.locator("#http-add-url").fill(address);
      assert.equal(await page.locator("#http-add-username").count(),0);
      assert.equal(await page.locator("#http-add-token").getAttribute("type"), "password");
      await page.locator("#http-add-token").fill(token);
      await page.locator("#http-channel-add").click();
      await page.locator("#http-channel-settings").waitFor();
      await page.locator("#account-direct-automatic").click();
      await wait(async () => (await channel()).triggerDefaults.direct.automatic);
      assert(!(await channel()).triggerDefaults.group.automatic);
      check("直接接入的 HTTP 账号也可独立设置私聊和群聊默认值");
      assert.equal(await page.locator("#http-channel-token").inputValue(), "");
      await verifyStored();
      check("从 HTTP 表单添加渠道且保持停用，凭据文件权限为 0600，配置和界面状态不含 Token");
    }
    await stop();
    await launch();
    await verifyStored();
    assert.equal((await channel()).triggerDefaults.direct.automatic, !managed);
    check("重启后配置仍存在，渠道保持停用");
    await shot("disabled");
    await stop();
    assert(!fs.readFileSync(path.join(root, "app.log"), "utf8").includes(token));
    check("应用日志没有记录 Token");
  },
);
