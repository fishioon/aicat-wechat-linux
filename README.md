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
2. 在 [AICat](https://github.com/fishioon/aicat) 的「扩展 → 添加」中安装生成的 `.tgz`。平台标识为 `wechat`。同一账号已接入时，重复添加会打开原连接，保留其配置与凭据。
3. 填写服务地址（如 `http://127.0.0.1:8080`）和服务 Token。首次启动会在持久化目录生成 `api-token`，也可用 `WECHAT_TOKEN` 指定。请同步升级宿主、插件和容器。保存时扫码，链接两分钟内一次有效。
4. 连接后，在「扩展 → 微信」的对应账号旁点击「打开网页」，可重新查看容器内的微信桌面。关闭后请从 AICat 重新打开，勿分享链接。这个入口需要容器、托管插件和 AICat 均支持网页授权。

## 触发规则和群聊发送

在 AICat 账号的「会话默认设置」中分别配置私聊和群聊，单个 Room 可按字段覆盖。托管插件接收消息时不再按备注筛选。原先限制过私聊范围的账号，升级前请核对私聊触发规则。

停用渠道后可修改「群聊发送」中的正则。只有本人设置的群备注匹配时才允许发送，默认为 `^ai\.`，公开群名不参与匹配。清空规则会禁止所有群聊发送。

容器先按 `WECHAT_DIRECT_REMARK_PATTERN` 和 `WECHAT_GROUP_REMARK_PATTERN` 筛选，默认均不过滤。直接使用 [HTTP 接口](https://github.com/fishioon/aicat/blob/main/docs/message-api.html) 时不会应用插件规则。

已跳过的消息不会补录。历史消息和定时任务保留，任务可在 Room 中关闭。图片未缓存时，容器可能自动打开会话。发送成功表示界面操作完成，实际送达以微信为准。

读取原件需要同步升级 AICat、托管插件和容器。下载请求只传 `media_id`。引用只用于定位，可在同一账号内原样转交。知道有效定位字段的调用方也能构造引用。容器在当前账号下按来源会话定位消息表，用本地 ID 和时间查行，再核对服务端 ID 或文件替换关系。历史媒体引用不能沿用。

群文件需要容器内的微信先下载到当前账号的文件目录。Agent 可按消息读取不超过 50 MiB 且能校验内容的原件。文件尚未落盘或无法确认内容时返回不可用，不按文件名猜测。升级需更新容器镜像，历史记录中只有标题的链接不会自动补成附件。
