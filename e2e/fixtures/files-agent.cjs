const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { callTool, content, emit } = require("./codex-protocol.cjs");

let headers,
  room,
  seq = 0;
require("node:readline")
  .createInterface({ input: process.stdin })
  .on("line", async (line) => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    if (method === "initialize") return emit({ id, result: { userAgent: "fixture" } });
    if (method === "thread/start" || method === "thread/resume") {
      room = params.cwd;
      const prefix = "mcp_servers.aicat.http_headers.";
      headers = Object.fromEntries(
        Object.entries(params.config)
          .filter(([k]) => k.startsWith(prefix))
          .map(([k, v]) => [k.slice(prefix.length), v]),
      );
      return emit({ id, result: { thread: { id: "file-thread" }, model: params.model } });
    }
    if (method !== "turn/start") return emit({ id, result: {} });
    emit({ id, result: { turn: { id: "file-turn" } } });
    const history = fs.readFileSync(path.join(room, "context/messages.log"), "utf8").trim().split("\n").map(JSON.parse);
    const other = fs.readFileSync(path.join(__dirname, "other-id"), "utf8");
    const ref = JSON.parse(Buffer.from(other, "base64url").toString());
    assert.deepEqual(Object.keys(ref).sort(), ["local", "msgid", "roomid", "time", "v"]);
    assert.equal(ref.v, 2);
    assert.equal(ref.roomid, "other@chatroom");
    const forged = Buffer.from(JSON.stringify({ ...ref, roomid: "files@chatroom" })).toString("base64url");
    const denied = await callTool(++seq, "messages_get_media", { media_id: forged }, headers);
    assert(denied.payload.result?.isError);
    const forwarded = await callTool(++seq, "messages_get_media", { media_id: other }, headers);
    const original = content(forwarded.payload);
    assert.equal(original.filename, "README.md");
    const otherBytes = fs.readFileSync(path.join(room, original.path));
    const results = [];
    for (const { file } of history.filter((m) => m.file)) {
      const { payload } = await callTool(++seq, "messages_get_media", { media_id: file.media_id }, headers);
      if (["不存在.md", "过大.md", "缺少摘要.md"].includes(file.filename)) {
        assert(payload.result?.isError);
        assert.equal(
          payload.result.content[0].text,
          file.filename === "过大.md" ? "MEDIA_TOO_LARGE" : "MEDIA_UNAVAILABLE",
        );
        continue;
      }
      const media = content(payload);
      assert.equal(media.filename, file.filename);
      const bytes = fs.readFileSync(path.join(room, media.path));
      assert.equal(bytes.length, file.filesize);
      if (file.filename === "README.md") assert.notDeepEqual(bytes, otherBytes);
      if (file.filename === "原件.bin") results.push(bytes.toString("hex"));
      else results.push(bytes.toString().split("\n").at(-1));
    }
    for (const [index, { image }] of history.filter((m) => m.image).entries()) {
      const { payload } = await callTool(++seq, "messages_get_media", { media_id: image.media_id }, headers);
      const media = content(payload);
      assert.equal(media.filename, index === 0 ? "image.jpg" : "image.gif");
      const file = path.join(room, media.path);
      const bytes = fs.readFileSync(file);
      if (index === 2) assert.deepEqual(bytes, fs.readFileSync(path.join(__dirname, "original.gif")));
      const frames = require("node:child_process").execFileSync("ffmpeg", [
        "-v", "error", "-i", file, "-vsync", "0", "-f", "framemd5", "-",
      ], { encoding: "utf8" });
      assert(frames.includes(index ? "160x120" : "1080x3430"));
      assert.equal(frames.split("\n").filter((s) => s.startsWith("0,")).length, index ? 3 : 1);
      fs.copyFileSync(file, path.join(__dirname, index + "-" + media.filename));
    }
    await callTool(++seq, "messages_send", { text: results.join(" ") }, headers);
    emit({
      method: "turn/completed",
      params: { threadId: params.threadId, turn: { id: "file-turn", status: "completed" } },
    });
  });
