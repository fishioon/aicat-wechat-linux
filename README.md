# AICat Linux 微信

每个容器运行一个微信账号。AICat 通过托管插件 `@aicat/wechat-linux` 连接容器，将会话同步到 Room。

[Webox 已归档](https://github.com/netcat-ai/webox)。旧版用户请先看[迁移说明](docs/migration.md)。

## 使用

在 macOS 上用 Apple container 构建镜像，并在仓库根目录打包插件。

```sh
bash container/download-wechat.sh
container build -t aicat-wechat-linux container
npm pack --ignore-scripts
```

1. 启动容器，挂载持久化目录到 `/webox/state`，将 8080 端口映射到本机。远程连接使用 HTTPS。
2. 在 [AICat](https://github.com/fishioon/aicat) 的「扩展 → 添加」中安装生成的 `.tgz`。已有同一微信账号的 HTTP 渠道时，先停用并移除该渠道，再添加插件账号。平台标识为 `wechat`，账号一致时保留 Room 和定时任务，两种接入方式分别保存同步进度。
3. 填写服务地址（如 `http://127.0.0.1:8080`）、微信 ID 或 `WECHAT_USERNAME`、服务 Token。首次启动会在持久化目录生成 `api-token`，也可用 `WECHAT_TOKEN` 指定。启用后扫码，链接两分钟内一次有效。
4. 连接后，在「扩展 → 微信」的对应账号旁点击「打开网页」，可重新查看容器内的微信桌面。关闭后请从 AICat 重新打开，勿分享链接。这个入口需要容器、托管插件和 AICat 均支持网页授权。

## 消息同步

停用渠道后，可在「消息同步」中设置 JavaScript 备注正则，保存后重新启用。

| 会话 | 默认规则 | 清空规则后 |
| --- | --- | --- |
| 私聊 | 同步全部私聊，填写正则后按对方备注筛选，包括自己发送的消息 | 同步全部，不限制发送 |
| 群聊 | 仅收发本人群备注匹配 `^ai\.` 的群，忽略公开群名 | 停止所有群聊收发 |

容器先按 `WECHAT_DIRECT_REMARK_PATTERN` 和 `WECHAT_GROUP_REMARK_PATTERN` 筛选，默认均不过滤。直接使用 [HTTP 接口](https://github.com/fishioon/aicat/blob/main/docs/message-api.html) 时不会应用插件规则。

已跳过的消息不会补录。历史消息和定时任务保留，任务可在 Room 中关闭。图片未缓存时，容器可能自动打开会话。发送成功表示界面操作完成，实际送达以微信为准。

群文件需要容器内的微信先下载到当前账号的文件目录。Agent 可按消息读取不超过 50 MiB 且能校验内容的原件。文件尚未落盘或无法确认内容时返回不可用，不按文件名猜测。升级需更新容器镜像，历史记录中只有标题的链接不会自动补成附件。
