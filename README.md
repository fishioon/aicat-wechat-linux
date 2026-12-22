# AICat Linux 微信插件和消息服务

容器运行 Linux 微信并提供 [AICat HTTP 消息接口](https://github.com/fishioon/aicat/blob/main/docs/message-api.html)。每个容器接入一个账号。AICat 在本机为每个账号运行一个托管插件，插件通过 HTTP 连接容器。

## 从源码构建

在仓库根目录使用 Apple container 构建镜像。微信安装包只用于本地构建。

```sh
bash container/download-wechat.sh
container build -t aicat-wechat-linux:0.5.1 container
npm pack --ignore-scripts
```

## 接入 AICat

1. 将持久化目录挂载到容器的 `/webox/state`，把端口 8080 映射到本机。远程接入使用 HTTPS。
2. 在 AICat「扩展」中从本地路径安装上一步打包的 `.tgz`。已有 HTTP 账号请先停用，在该账号设置中选择「切换到托管插件」，保留原账号、Room 和游标。
3. 在插件设置中填写微信服务地址（如 `http://127.0.0.1:8080`）、账号（原始微信 ID 或容器指定的 `WECHAT_USERNAME`）和服务 Token。首次启动时容器会把 Token 写到持久化目录的 `api-token`，也可通过 `WECHAT_TOKEN` 指定。启用后按提示扫码。登录链接两分钟内有效且只能使用一次。
4. 在该渠道的「消息同步」中调整备注正则。已启用的渠道请先停用，保存后重新启用。使用 JavaScript 正则表达式，例如 `^(ai|team)\.`。
   - 私聊备注正则默认为空，同步全部私聊。填写后只同步对方备注匹配的私聊，包括自己发出的消息。发送仍依次使用备注、微信号或昵称。
   - 群聊备注正则默认为 `^ai\.`。只有本人设置的群备注匹配时才同步和发送。公开群名不参与匹配。清空正则后所有群都停止收发。

直接接入 HTTP 消息源会跳过插件，默认会收到所有私聊和群聊。容器可独立设置 `WECHAT_DIRECT_REMARK_PATTERN` 和 `WECHAT_GROUP_REMARK_PATTERN`，两者默认都为空，表示不额外过滤。容器先筛选消息，插件再根据本机设置筛选。插件向容器连接时只传账号和密码。

插件要求容器声明 `room_remarks` 能力。消息页的 `room_remarks` 按会话 ID 提供这一页涉及的备注，插件跳过消息后仍沿用该页游标。群发前插件读取 `/v1/room` 的 `remark`，匹配后随发送请求携带 `expected_remark`。容器在发送时核对备注是否仍然一致。

AICat 保留原 Room 历史，不补录已跳过的消息。已有定时任务独立运行，如需停止请在 Room 中关闭。发送成功表示界面脚本已完成，实际送达由微信决定。

## 从旧版原生插件迁移

先停用旧渠道、停止旧容器并备份渠道状态目录。新容器继续将原来的 `runtime` 目录挂载到 `/webox/state`，将上一级目录的 `cursor-<微信账号ID>.json` 作为 [AICat 离线迁移](https://github.com/fishioon/aicat/blob/main/docs/development.md#渠道账号离线迁移) 的 cursor_file，核对账号和地址后沿用原 Room 和定时任务。

服务接受原插件的数字游标。没有进度时回看最近五天。各会话共用一个 `sort_seq` 游标，每轮先按 `SessionTable.last_timestamp` 筛选可能有新消息的会话，再从对应消息表读取已结束的秒。游标所在秒尚未读完时会继续查询这一秒。会话表不可用时沿用原来的扫描方式。缺少服务端 ID 的消息最多等待至创建满 60 秒。游标推进后才入库且排序号不大于游标的消息不会补读。
