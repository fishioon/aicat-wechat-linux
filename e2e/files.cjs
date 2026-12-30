const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");
const [, , binary, output, aicat, mode] = process.argv;
if (!binary || !output || !aicat || fs.existsSync(output)) throw Error("需要 AICat E2E、全新输出目录和宿主源码路径");
const fixture = (name) => path.resolve(aicat, "e2e/fixtures", name);
const { runE2E } = require(path.resolve(aicat, "e2e/lib/harness.cjs"));
const { startWithCodex, writeLauncher } = require(fixture("codex-launcher.cjs"));
runE2E(
  {
    scenario: "wechat-linux-files",
    autoLaunch: false,
    config:
      "roomDefaults:\n  agent: codex\n  automatic: false\nsystemProxy:\n  enabled: false\nextensions:\n  codex:\n    defaultModel: fixture/room-a\n  traffic:\n    enabled: false\n",
  },
  async ({ home, root, rpc, check, wait, shot, launch, openRoom, stop }) => {
    const log = fs.openSync(path.join(root, "container.log"), "w");
    const service = spawn("bun", ["e2e/fixtures/files.ts", root, mode], { stdio: ["ignore", log, log] });
    fs.closeSync(log);
    try {
      const read = (name) => fs.readFileSync(path.join(root, name), "utf8");
      const { secret, ...values } = await wait(() => JSON.parse(read("fixture.json")));
      const providers = require(fixture("room-provider.cjs")).seedRoomProvider(home);
      fs.appendFileSync(path.join(home, "aicat.yaml"), "providers: " + JSON.stringify(providers) + "\n");
      fs.copyFileSync(fixture("codex-protocol.cjs"), path.join(root, "codex-protocol.cjs"));
      const agent = path.join(root, "files-agent.cjs");
      fs.copyFileSync(path.join(__dirname, "fixtures/files-agent.cjs"), agent);
      const codex = path.join(root, "codex");
      writeLauncher(codex, agent);
      await startWithCodex(root, (extraEnv) => launch({ extraEnv }), rpc, codex);
      const [pkg] = JSON.parse(execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", root]));
      await rpc("InstallExtensionSource", { source: path.join(root, pkg.filename) });
      const { id } = await rpc("ConfigureMessageChannel", "wechat-linux", { values });
      await rpc("SetExtensionEnabled", id, true);
      const rooms = await wait(async () => {
        const list = await rpc("ListRooms");
        return list.length === 2 && list;
      });
      const room = rooms.find((r) => r.conversation === "files@chatroom");
      const messages = (r) =>
        read("home/rooms/" + r.id + "/context/messages.log")
          .trim()
          .split("\n")
          .map(JSON.parse);
      const [link, file, chinese, missing, large, unsafe, noHash] = messages(room);
      assert.equal(link.msgtype, "link");
      assert.equal(file.msgtype, "file");
      assert.equal(file.file.filename, "README.md");
      const other = messages(rooms.find((r) => r !== room))[0].file.media_id;
      assert.notEqual(file.file.media_id, other);
      fs.writeFileSync(path.join(root, "other-id"), other);
      assert.equal(chinese.file.filename, "项目 说明.md");
      assert(missing.file.media_id && large.file.media_id && noHash.file.media_id);
      assert(!unsafe.file);
      check("原始群消息经容器和托管插件进入 Room，类型 74 和 6 均有媒体引用，普通链接保持不变");
      if (mode === "media") {
        assert.equal(messages(room).filter((m) => m.image?.media_id).length, 4);
        assert.deepEqual(messages(room).slice(-3).map((m) => m.msgtype), ["voip", "system", "emotion"]);
        check("通话、系统通知和缺少摘要的表情保留原始消息类型");
      }
      await rpc("UpdateRoomSettings", room.id, {
        ...room.settings,
        automatic: true,
        agent: "codex",
        model: "fixture/room-a",
      });
      await openRoom(room.id);
      service.kill("SIGUSR1");
      const sent = await wait(() => read("sent.log").trim().split("\n").map(JSON.parse), 25000);
      assert.deepEqual(sent, [{ target: "ai.文件群", item: { kind: "text", text: secret + " 第二份 00ff0a0d80" } }]);
      check(
        "上传完成替换消息 ID、延迟落盘后，模拟 Agent 经 MCP 读到同名同大小文件的正确原件和中文文件，将末尾随机值回传原群",
      );
      check("从本地消息子类型识别文件，经资源表校验二进制原件，字节保持一致");
      check("转交后仍能读取来源群原件，拒绝会话与消息不匹配的引用、路径穿越、符号链接、缺失摘要和超限文件");
      if (mode === "media") check("Agent 经 MCP 读取 1080×3430 长图、两类三帧 WXGF 表情和字节不变的 GIF");
      await wait(() => read("codex-trace.jsonl").includes("turn/completed"));
      await shot("files");
      await rpc("SetExtensionEnabled", id, false);
      await stop();
    } finally {
      service.kill("SIGTERM");
    }
  },
);
