# aicat Linux 微信渠道

`@aicat/wechat-linux` 把 [Webox](https://github.com/netcat-ai/webox) 中运行的 Linux 微信接入 aicat：Webox 读取微信本地数据库并通过微信界面发送，本扩展按 Webox 游标拉取消息提交到 aicat Room，并在 Agent 显式调用 `messages_send` 时经 Webox 回复文本或原文件。

## 使用

1. 按 Webox 说明启动容器，在 noVNC 页面登录微信。
2. 在微信中给需要接入的联系人或群聊设置以 `webox.` 开头的备注，例如 `webox.客户A`。aicat 使用完整备注作为 Room 的默认显示名。
3. aicat → 扩展 → Linux 微信，安装后填写 Webox 地址（如 `http://127.0.0.1:38080`）与 Token（Webox 状态目录下的 `weagent/api-token`），保存并启用。打开渠道时，插件向 Webox 查询当前登录账号，恢复该账号的游标并在返回值中交回账号 ID。宿主据此绑定之后，第一条消息才会送入 Room。首次打开失败时渠道保持停用；停用时终止轮询并保留游标。应用重启时复核上次绑定的账号；Webox 已换号时，手动停用并重新启用即可绑定新账号。
4. 在「消息」Room 管理页为对应 Room 开启自动处理。

只有备注以 `webox.` 开头的会话会进入 aicat。首次启用会导入 Webox 默认最近五天的消息作为历史，只保存不触发。群聊只有在消息 @ 当前微信账号时才按 Chat 规则触发。

发送回执 `sent` / `webox_ui` 表示 Webox 已完成微信界面的发送脚本。实际送达由微信决定。

带 Webox 文件引用的图片和 GIF 保存 `image.media_id`，引用回复保存原消息 ID。Agent 需要看图时，aicat 通过渠道调用 Webox 的 `GET /ilink/bot/media` 取回文件，按 Webox 提供的文件名保存在 Room。支持按需取图的 Webox 在新消息只有缩略图时会重新检查大图缓存，必要时打开会话一次并等待大图下载。此操作可能将会话标为已读。大图仍不可用时，本次取图返回暂不可用，之后可重试。已缓存的旧附件保持原样。

发送文件时，在扩展中填写「Webox 共享媒体目录」，即 aicat 可访问的 Webox `<state>/shared` 本机路径。插件把原文件临时放入目标会话的 `outbox/`，向现有 `sendmessage` 接口传相对路径，调用结束后清理暂存文件。使用文本收发时可留空。

## 开发与验收

```sh
npm install
npm run check
npm run e2e -- --aicat ../aicat
```

E2E 构建 aicat 的 e2e 二进制，经本机 registry 安装实际包，用 Webox HTTP 协议替身与 Codex app-server 协议替身在隔离 Home 中验证完整链路；报告、日志与截图保存在 `build/`。替身不证明真实微信收发。

联系人接口的 nickname、wechat_id、avatar_url 按真实发送者 ID 写入私聊 members；Room 名称继续使用完整备注，群聊不会生成个人身份。腾讯 qlogo.cn 的 HTTP 头像使用 HTTPS，其余头像仅接受 HTTPS。
