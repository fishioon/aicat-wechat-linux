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
const id = "wechat-linux:" + username;
const token = crypto.randomBytes(32).toString("hex");

runE2E({
  scenario: "wechat-linux-http-registration",
  async upstream(req,res) {
    if (req.method !== "POST" || req.url !== "/v1/connect") return res.writeHead(404).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    if (input.password !== token || input.username !== username) return res.writeHead(401).end();
    return res.end(JSON.stringify({channel_id:"wechat-linux",username,name:"微信",token:"session",account_id:"wxid_fixture",capabilities:["rooms","send","media"]}));
  },
  config: "roomDefaults:\n  automatic: false\nsystemProxy:\n  enabled: false\nextensions:\n  traffic:\n    enabled: false\n",
}, async ({ home, root, fixturePort, page, rpc, check, wait, shot, stop, launch }) => {
  page.setDefaultTimeout(7000);
  const credentials = path.join(home, "credentials", "channels", "wechat-linux", crypto.createHash("sha256").update(username).digest("hex") + ".json");
  const channel = async () => (await rpc("State")).messageChannels?.[id];
  const verifyStored = async () => {
    const state = await rpc("State");
    const ext = state.extensions.find(item => item.id === id);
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
  await page.getByText("接入 HTTP 消息源", {exact:true}).click();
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
  await shot("registered");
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
});
