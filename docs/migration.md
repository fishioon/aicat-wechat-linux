# 微信渠道迁移

## 从 Webox 切换

[Webox](https://github.com/netcat-ai/webox) 已归档。旧版 Docker 服务和 HTTP API 的调用方需要改用 [AICat HTTP 消息接口](https://github.com/fishioon/aicat/blob/main/docs/message-api.html)。

1. 停用旧渠道，停止旧容器，备份旧服务状态和 AICat 数据目录。保留旧镜像以便回退。
2. 按[使用说明](../README.md#使用)创建独立的持久化目录并登录。容器内仍使用 `/webox/state`，不要让两个容器共用可写目录。
3. 核对账号、会话、同步范围和消费进度，再开启自动处理。旧 Webox 的游标和共享文件目录不能直接当作托管插件的配置。
4. 回退时先停用新渠道，再恢复原服务和配套状态，核对切换期间的消息以免重复处理。

## 从旧版原生插件迁移

先停用旧渠道、停止旧容器并备份渠道状态目录。新容器继续将原来的 `runtime` 目录挂载到 `/webox/state`，将上一级目录的 `cursor-<微信账号ID>.json` 作为 [AICat 离线迁移](https://github.com/fishioon/aicat/blob/main/docs/development.md#渠道账号迁移) 的 cursor_file，核对账号和地址后沿用原 Room 和定时任务。

服务接受原插件的数字游标。没有进度时回看最近五天。各会话共用一个 `sort_seq` 游标，每轮先按 `SessionTable.last_timestamp` 筛选可能有新消息的会话，再从对应消息表读取已结束的秒。游标所在秒尚未读完时会继续查询这一秒。会话表不可用时沿用原来的扫描方式。缺少服务端 ID 的消息最多等待至创建满 60 秒。游标推进后才入库且排序号不大于游标的消息不会补读。

## 备注与发送校验

插件要求容器声明 `room_remarks` 能力。消息页的 `room_remarks` 按会话 ID 提供这一页涉及的备注，插件跳过消息后仍沿用该页游标。群发前插件读取 `/v1/room` 的 `remark`，匹配后随发送请求携带 `expected_remark`。容器在发送时核对备注是否仍然一致。
