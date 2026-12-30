import { wxgfSamples } from "./wxgf";
import { mock } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const root = process.argv[2];
const bot = "wxid_fixture";
const group = "files@chatroom";
const other = "other@chatroom";
const md5 = (input: string | Buffer) => createHash("md5").update(input).digest("hex");
const state = path.join(root, "fixture");
const account = path.join(state, "xwechat_files", bot + "_abcd");
const dbDir = path.join(account, "db_storage");
const month = path.join(account, "msg/file/2026-12");
process.env.WEBOX_HOME = process.env.WEBOX_STATE_DIR = state;
process.env.WECHAT_TOKEN = randomUUID();
process.env.WECHAT_GROUP_REMARK_PATTERN = "^ai\\.";
fs.mkdirSync(month, { recursive: true });
fs.mkdirSync(path.join(dbDir, "message"), { recursive: true });
fs.writeFileSync(path.join(dbDir, "message/message_0.db"), "");
fs.writeFileSync(path.join(dbDir, "message/message_resource.db"), "");
fs.writeFileSync(
  path.join(state, "wechat.key"),
  JSON.stringify({
    wxid: bot,
    dbDir,
    keys: {
      "contact/contact.db": "fixture",
      "message/message_0.db": "fixture",
      "message/message_resource.db": "fixture",
    },
  }),
);

const db = new Database(":memory:", { safeIntegers: true });
db.run("CREATE TABLE contact(username,remark,nick_name,alias,big_head_url,small_head_url,delete_flag DEFAULT 0)");
db.run("INSERT INTO contact(username,remark) VALUES (?,?), (?,?), (?,?)", [
  bot,
  "",
  group,
  "ai.文件群",
  other,
  "ai.其他群",
]);
db.run("CREATE TABLE Name2Id(user_name)");
db.run("INSERT INTO Name2Id VALUES ('friend')");
for (const room of [group, other]) {
  db.run(`CREATE TABLE Msg_${md5(room)} (local_id INTEGER PRIMARY KEY,server_id INTEGER,sort_seq INTEGER,local_type INTEGER,
    create_time INTEGER,real_sender_id DEFAULT 1,message_content,WCDB_CT_message_content,source,WCDB_CT_source,origin_source DEFAULT 0)`);
}
let seq = (Math.floor(Date.now() / 1000) - 3) * 1000;
function add(room: string, content: string, type = 49, source = "") {
  db.run(
    `INSERT INTO Msg_${md5(room)} (server_id,sort_seq,local_type,create_time,message_content,source) VALUES (?,?,?,?,?,?)`,
    [4000000000000000000n + BigInt(++seq), seq, type, Math.floor(seq / 1000), "friend:\n" + content, source],
  );
}
const secret = randomUUID();
const body = "# 项目说明\n" + "正文".repeat(4750) + "\n" + secret;
const wrong = body.replace(secret, randomUUID());
const file = (name: string, data: string | Buffer, type: number) =>
  `<msg><appmsg appid=""><title><![CDATA[${name}]]></title><type>${type}</type><appattach><totallen>${Buffer.byteLength(data)}</totallen><fileext>${path.extname(name).slice(1)}</fileext></appattach><md5>${md5(data)}</md5></appmsg></msg>`;
fs.writeFileSync(path.join(month, "README.md"), wrong);
fs.writeFileSync(path.join(month, "项目 说明.md"), "第二份");
add(other, file("README.md", wrong, 6));
add(group, "<msg><appmsg><title>README.md</title><type>5</type><url>https://example.org</url></appmsg></msg>");
add(group, file("README.md", body, 74));
const pendingID = 4000000000000000000n + BigInt(seq);
add(group, file("项目 说明.md", "第二份", 6));
add(group, file("不存在.md", wrong, 6));
add(group, file("过大.md", wrong, 6).replace(/<totallen>.*?<\/totallen>/, "<totallen>52428801</totallen>"));
add(group, file("../README.md", wrong, 6));
add(group, file("缺少摘要.md", wrong, 6).replace(/<md5>.*?<\/md5>/, ""));
fs.writeFileSync(path.join(month, "缺少摘要.md"), wrong);
const binary = Buffer.from([0, 255, 10, 13, 128]);
fs.writeFileSync(path.join(month, "原件.bin"), binary);
add(
  group,
  file("原件.bin", binary, 6)
    .replace(/<md5>.*?<\/md5>/, "")
    .replace("<type>6</type>", ""),
  6 * 2 ** 32 + 49,
);
db.run("CREATE TABLE ChatName2Id(user_name)");
db.run("INSERT INTO ChatName2Id VALUES (?)", [group]);
db.run("CREATE TABLE MessageResourceInfo(chat_id,message_local_id,message_create_time,message_local_type,packed_info)");
db.run(
  `INSERT INTO MessageResourceInfo SELECT 1,local_id,create_time,local_type,? FROM Msg_${md5(group)} ORDER BY local_id DESC LIMIT 1`,
  [Buffer.from(md5(binary))],
);
fs.symlinkSync(path.join(month, "README.md"), path.join(month, "不存在.md"));

if (process.argv[3] === "media") {
  const { large, animation, gif } = wxgfSamples();
  const date = new Date(seq);
  const month = date.getFullYear() + "-" + String(date.getMonth() + 1).padStart(2, "0");
  const img = path.join(account, "msg", "attach", md5(group), month, "Img");
  fs.mkdirSync(img, { recursive: true });
  fs.writeFileSync(path.join(img, md5(large) + ".dat"), large);
  add(group, `<msg><img md5="${md5(large)}"/></msg>`, 3);
  for (const data of [animation, gif]) {
    const hash = md5(data);
    const dir = path.join(account, "cache", month, "Emoticon", hash.slice(0, 2));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, hash), data);
  }
  add(group, `<msg><emoji md5="${md5(animation).toUpperCase()}"/></msg>`, 47);
  add(group, `<msg><appmsg><type>8</type><appattach><emoticonmd5>${md5(gif)}</emoticonmd5></appattach></appmsg></msg>`);
  add(group, `<msg><appmsg><md5>${md5(animation)}</md5></appmsg></msg>`, 8 * 2 ** 32 + 49);
  add(group, "", 50);
  add(group, "系统通知", 10000);
  add(group, "<msg><emoji/></msg>", 47);
  fs.writeFileSync(path.join(root, "original.gif"), gif);
}

mock.module("../../container/wx-db-proxy", () => ({
  readRows: (_file: string, _key: string, sql: string, params: (string | bigint | number)[]) =>
    db
      .query<Record<string, unknown>, typeof params>(sql)
      .all(...params)
      .map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([key, value]) => [key, value instanceof Uint8Array ? Buffer.from(value) : value]),
        ),
      ),
  closeAll: () => db.close(),
}));
mock.module("../../container/key-init", () => ({ ensureKeys: () => ({ status: "ready" }) }));
mock.module("../../container/login", () => ({
  browser: () => new Response(null, { status: 404 }),
  icon: "",
  websocket: undefined,
}));
mock.module("../../container/wx-send", () => ({
  checkMainWindow: async () => true,
  openChatUI: () => {
    throw Error("unexpected UI action");
  },
  sendUI: (target: string, item: unknown) =>
    fs.appendFileSync(path.join(root, "sent.log"), JSON.stringify({ target, item }) + "\n"),
}));
const serve = Bun.serve;
Bun.serve = (opts) => {
  const handler = opts.fetch;
  if (!handler) throw Error("missing container handler");
  const server = serve(
    Object.assign(opts, {
      port: 0,
      hostname: "127.0.0.1",
      fetch(request: Request, server: Bun.Server<unknown>) {
        const params = new URL(request.url).searchParams;
        const ref = params.get("media_id");
        if (ref && params.has("roomid")) return new Response(null, { status: 400 });
        if (ref && JSON.parse(Buffer.from(ref, "base64url").toString()).msgid === String(pendingID)) {
          setTimeout(() => fs.writeFileSync(path.join(month, "README(1).md"), body), 250);
        }
        return handler.call(server, request, server);
      },
    }),
  );
  fs.writeFileSync(
    path.join(root, "fixture.json"),
    JSON.stringify({
      password: process.env.WECHAT_TOKEN,
      endpoint: server.url.origin,
      secret,
    }),
  );
  return server;
};
await import("../../container/server");
process.on("SIGUSR1", () => {
  const complete = file("README.md", body, 6).replace(
    "</appattach>",
    `<overwrite_newmsgid>${pendingID}</overwrite_newmsgid></appattach>`,
  );
  db.run(`UPDATE Msg_${md5(group)} SET server_id=?, message_content=? WHERE server_id=?`, [
    pendingID + 100n,
    complete,
    pendingID,
  ]);
  add(group, "@虾虾 读文件", 1, "<atuserlist>" + bot + "</atuserlist>");
});
