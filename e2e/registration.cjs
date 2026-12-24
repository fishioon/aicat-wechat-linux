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
const httpId = "http@wechat:" + username;
let id = httpId;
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
      if (input.password !== token || input.username !== username) return res.writeHead(401).end();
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
      "roomDefaults:\n  automatic: false\nsystemProxy:\n  enabled: false\nextensions:\n  traffic:\n    enabled: false\n",
  },
  async ({ home, root, fixturePort, page, rpc, check, wait, shot, stop, launch }) => {
    if (managed) {
      const fixtures = path.join(aicat, "e2e/fixtures");
      require(path.join(fixtures, "room-provider.cjs")).seedRoomProvider(home);
      const codex = require(path.join(fixtures, "codex-launcher.cjs")).installCodex(root);
      fs.copyFileSync(path.join(fixtures, "codex-agent.cjs"), path.join(root, "codex-agent.cjs"));
      fs.appendFileSync(
        path.join(home, "aicat.yaml"),
        "messageExecution:\n  codexBinary: " + JSON.stringify(codex) + "\n",
      );
    }
    await launch();
    page.setDefaultTimeout(7000);
    const credentials = path.join(
      home,
      "credentials",
      "channels",
      "http@wechat",
      crypto.createHash("sha256").update(username).digest("hex") + ".json",
    );
    const channel = async () => (await rpc("State")).messageChannels?.[id];
    const verifyStored = async () => {
      const state = await rpc("State");
      const ext = state.extensions.find((item) => item.id === id);
      assert(ext && !ext.enabled && !ext.enabling);
      assert.equal(state.messageChannels[id].configured, true);
      assert.equal(state.messageChannels[id].accountId, "wxid_fixture");
      assert.equal(state.messageChannels[id].endpoint, address);
      assert.equal(fs.statSync(credentials).mode & 0o777, 0o600);
      assert(fs.readFileSync(credentials, "utf8").includes(token));
      assert(!JSON.stringify(state).includes(token));
      assert(!fs.readFileSync(path.join(home, "aicat.yaml"), "utf8").includes(token));
    };
    assert.equal(await channel(), undefined);
    assert(!fs.existsSync(credentials));
    check("全新 AICat Home 中没有 Linux 微信渠道和凭据");
    await page.locator("#nav-extensions").click();
    await page.locator("#extensions-all").click();
    await page.locator("#channel-package-add").click();
    await page.getByText("接入 HTTP 消息源", { exact: true }).click();
    const address = "http://127.0.0.1:" + fixturePort;
    await page.locator("#http-add-url").fill(address);
    await page.locator("#http-add-username").fill(username);
    assert.equal(await page.locator("#http-add-token").getAttribute("type"), "password");
    await page.locator("#http-add-token").fill(token);
    await page.locator("#http-channel-add").click();
    await page.locator("#http-channel-settings").waitFor();
    assert.equal(await page.locator("#http-channel-token").inputValue(), "");
    await verifyStored();
    check("从 HTTP 表单添加渠道且保持停用，凭据文件权限为 0600，配置和界面状态不含 Token");
    if (managed) {
      const [pkg] = JSON.parse(
        execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", root]),
      );
      await rpc("InstallExtensionSource", { source: path.join(root, pkg.filename) });
      await rpc("RemoveHTTPChannel", id);
      id = "wechat-linux:" + username;
      await page.locator("#extension-wechat-linux").click();
      await page.locator("#channel-username").fill(username);
      await page.locator("#channel-endpoint").fill(address);
      await page.locator("#channel-password").fill(token);
      const direct = page.locator("#channel-direct_remark_pattern");
      const group = page.locator("#channel-group_remark_pattern");
      assert.equal(await direct.inputValue(), "");
      assert.equal(await group.inputValue(), "^ai\\.");
      await direct.fill("[");
      assert.equal(await direct.evaluate((input) => input.checkValidity()), false);
      await direct.fill("^vip\\.[0-9]+$");
      await group.fill("^(team|lab)\\.");
      await shot("managed");
      await page.locator("#native-channel-settings button.primary").click();
      await wait(
        async () =>
          (await rpc("ReadExtensionConfig", id)).settings?.group_remark_pattern === "^(team|lab)\\.",
      );
      check("实际安装托管插件，添加账号时显示默认正则、检查语法并保存自定义规则");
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
      await group.waitFor();
      assert(await group.isDisabled());
      assert.equal(await group.inputValue(),"^(team|lab)\\.");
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
      assert.deepEqual(rooms.map((r) => r.conversation).sort(), ["g@chatroom", "p"]);
      assert(connections.length >= 3 && connections.every((keys) => keys.join(",") === "password,username"));
      check("容器只收到账号和密码，插件只让备注匹配的私聊和群聊进入 Room");
      const directRoom = rooms.find((r) => r.conversation === "p");
      await rpc("UpdateRoomSettings", directRoom.id, {
        ...directRoom.settings,
        automatic: true,
        model: "fixture/room-a",
      });
      batch = 2;
      await wait(() => sent.length === 1, 20000);
      assert.equal(sent[0].roomid, "p");
      assert.equal(sent[0].text.content, "MCP reply p2");
      check("模拟私聊经 Room 和 Agent 触发 MCP 显式回复，模拟服务收到正确目标和内容");
      batch = 3;
      await wait(() => cursors.includes("3"));
      assert.equal((await rpc("ListRooms")).length, 2);
      await rpc("SetExtensionEnabled", id, false);
      cursors.length = 0;
      await rpc("SetExtensionEnabled", id, true);
      await wait(() => cursors.length);
      assert.equal(cursors[0], "3");
      check("整页消息被过滤时仍推进游标，重连从已保存的进度继续");
      await rpc("SetExtensionEnabled", id, false);
      await rpc("RemoveHTTPChannel", id);
      id = httpId;
      await rpc("RegisterHTTPChannel", "", "", address, username, token);
    }
    await stop();
    await launch();
    await verifyStored();
    check("重启后配置仍存在，渠道保持停用");
    await rpc("RemoveHTTPChannel", id);
    await wait(async () => !(await channel()));
    assert(!fs.existsSync(credentials));
    await stop();
    await launch();
    assert.equal(await channel(), undefined);
    assert(!fs.existsSync(credentials));
    check("移除后凭据已清理，重启后渠道没有恢复");
    await shot("removed");
    await stop();
    assert(!fs.readFileSync(path.join(root, "app.log"), "utf8").includes(token));
    check("应用日志没有记录 Token");
  },
);
