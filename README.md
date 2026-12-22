# AICat Linux 微信消息服务

容器运行 Linux 微信并提供 [AICat HTTP 消息接口](https://github.com/fishioon/aicat/blob/main/docs/message-api.html)。每个容器接入一个账号。

## 从源码构建

在仓库根目录使用 Apple container 构建镜像。微信安装包只用于本地构建。

```sh
bash container/download-wechat.sh
container build -t aicat-wechat-linux:0.5.0 container
```

## 接入 AICat

1. 将持久化目录挂载到容器的 `/webox/state`，把端口 8080 映射到本机。远程接入使用 HTTPS。
2. 在 AICat「扩展 → 接入 HTTP 消息源」填写服务地址（如 `http://127.0.0.1:8080`）、username（默认填当前账号的原始微信 ID，也可在容器指定固定的 `WECHAT_USERNAME`）和密码（服务 Token）。登录链接两分钟内有效，打开后只能使用一次。服务首次启动会把 Token 写到持久化目录下的 `api-token`，也可以用 `WECHAT_TOKEN` 指定。
3. 按提示打开登录页并扫码，等待初始化完成，确认账号后启用渠道。切换账号时单独添加新账号。
4. 所有私聊和群聊均会同步到 AICat，在 AICat「消息」中按需配置自动处理。群聊中只有 @ 当前账号的消息才按 Chat 规则触发。发送私聊时依次使用备注、微信号或昵称；发送群聊时默认要求群备注命中 `^ai\.`（可通过 `WECHAT_GROUP_REMARK_PATTERN` 修改，留空则按群备注或群名发送）。发送成功表示界面脚本已完成，实际送达由微信决定。

## 从原生插件迁移

先停用旧渠道、停止旧容器并备份渠道状态目录。新容器继续将原来的 `runtime` 目录挂载到 `/webox/state`，将上一级目录的 `cursor-<微信账号ID>.json` 作为 [AICat 离线迁移](https://github.com/fishioon/aicat/blob/main/docs/development.md#渠道账号离线迁移) 的 cursor_file，核对账号和地址后沿用原 Room 和定时任务。

服务接受原插件的数字游标。没有进度时回看最近五天，所有消息按统一时间窗口处理。各会话共用一个 `sort_seq` 游标，每轮读取已结束的秒。缺少服务端 ID 的消息最多等待至创建满 60 秒。游标推进后才入库且排序号不大于游标的消息不会补读。
