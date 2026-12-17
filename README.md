# aicat Linux 微信渠道

`@aicat/wechat-linux` 通过 Apple container 运行 Linux 微信。容器内的只读数据库代理通过本机 Unix Socket 提供查询，发送脚本在容器内操作微信界面。

## 使用

1. 准备 Apple container 和本仓库构建的微信镜像。默认镜像名为 `aicat-wechat-linux:dev`。安装包仅用于构建镜像，不随 npm 包分发。
2. 在 aicat 的「扩展 → Linux 微信」中直接启用。仅需自定义镜像、容器名称或 noVNC 端口时，才在「高级设置」里修改并保存。首次登录按提示打开本机 noVNC 页面，扫码后重试启用。默认端口为 6080。
3. 在微信中给需要接入的联系人或群聊设置以 `webox.` 开头的备注，例如 `webox.客户A`。完整备注作为 Room 默认显示名。在「消息」中按需开启自动处理。群聊中只有 @ 当前账号的消息才按 Chat 规则触发。
4. 发送回执 `wechat_ui` 表示界面脚本已完成，实际送达由微信决定。切换微信账号后，手动停用并重新启用渠道。

发送文件时，插件会把文件暂存到容器挂载的 outbox，调用结束后清理。图片通过媒体 ID 按需读取本地缓存，引用回复保留原消息 ID。

## 消息读取

每个账号共用一个 `sort_seq` 游标。每轮读取已结束的秒，合并已接入会话的消息，按排序号提交。相同排序号的消息全部提交成功后才会越过该位置。遇到尚未取得服务端 ID 的消息，会暂缓该排序号和后面的消息，直到获取 ID 或该消息创建满 60 秒。消息在游标推进之后才入库，且排序号不大于游标时，不会被补读。

进度保存在渠道状态目录的 `cursor-<微信账号ID>.json` 中，包含全局游标 `cursor` 和历史消息分界时间 `baseline`。

从旧版升级时，先停止渠道，核对旧文件中的 `accountId`，将 `cursor-<账号SHA256>.json` 改名为 `cursor-<微信账号ID>.json` 后再启动新版。保留文件内容，若目标文件已存在，先核对进度，避免覆盖。

没有消费进度时回看最近五天，首次启用之前的消息标为历史，不触发 Agent。后续重启从已保存的位置继续读取。

## 从源码构建

在仓库根目录执行以下命令。镜像与插件分别构建。

```sh
bash container/download-wechat.sh
container build -t aicat-wechat-linux:dev container
npm install
npm run check
npm pack
```
