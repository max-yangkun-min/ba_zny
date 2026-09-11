# 分组改名：清掉旧名兼容面

对应 issue #2603，前置改动见 PR #2594（`chat_projects` → `chat_groups` 全链路改名）。

## 为什么现在清

#2594 按「只加不删」保留了四块旧名兼容面。事后复核发现它们的价值差别很大：

| 兼容面 | 保护对象 | 真实价值 |
|---|---|---|
| DB 只读视图 `chat_projects` | 旧镜像进程按旧表名读 | **≈ 0**：列 `sessions.chat_project_id` 已经改名，旧镜像的会话查询（`SELECT … chat_project_id FROM sessions`）照样当场报错，视图救不回任何真实读者 |
| 旧路由 `/api/chat-projects` | 硬编码旧路径的调用方 | 小：本仓库零调用方；内置 Web 与服务端同镜像发布，永远同版本 |
| 旧字段 `chat_project_id`（收发双向） | 旧 Web bundle / 旧 SDK 接入方 | 小：内置 Web 同上；只有第三方 SDK 接入方可能依赖 |
| SDK 别名 `ChatProject` / `chatProjects` | 第三方 TS 接入方 | 小且**响亮**：编译期报错，不是静默失效 |

关键判断：**内置 Web 不构成任何兼容理由**——它和服务端在同一个镜像里发布，不存在版本错配。唯一可能的受众是第三方 SDK 接入方，而目前没有第三方接入方（已与产品确认），所以这四块兼容面当下保护的对象是零；仓外也只剩历史部署数据库，不读这些旧名。因此一次清干净。

因此决定一次清干净，不留长期兼容分支。

## 决定

四块全清：

1. **旧路由**：删 `legacy_router` 与 `app.py` 的注册，以及 Python/Go 两个 admission 名单里的 `chat-projects`。
2. **旧字段**：删 `chat_project_id` 的接收（query 与 body）与下发（Python 的 `_session_to_dict`、Go 的 `sessionPayload` 与 search 序列化），以及前端两份 schema 里的旧字段。
3. **SDK**：删 `ChatProject` / `ChatProjectsResource` / `client.chatProjects` 与 `chat_project_id` 旧字段；README 去掉弃用说明，重新生成 public-api 报告。
4. **DB 视图**：PG 追加一条 `DROP VIEW` 的 revision（`RequiredRevision` 跟进），SQLite 启动期幂等 `DROP VIEW IF EXISTS`。

## DB 迁移为什么追加 revision 而不是改历史迁移

视图是 `b4d8f02c7a19` 建的。改那条迁移看起来更短，但已经跑到 head 的环境（本地/测试 PG、跟 main 的 beta 部署）会永久留一个没人读的孤儿视图。追加一条 `DROP VIEW IF EXISTS` 对没跑过的环境是无害空操作，对跑过的环境才是真的清干净。

SQLite 侧的清理放在 `ensure_sqlite_legacy_columns`（每次启动都跑、幂等），同一个理由。

## 明确保留

- **数据迁移本身**：表/列/索引改名不是债务，是升级路径，保留。
- **旧会话的上下文墓碑** `agent-instructions-chat-project`：投影器按贡献名找旧条目，删了老会话按旧名发过的快照就永远撤不回来。
- **历史 Alembic 文件**：迁移链历史，改动它会让已升级环境对不上账。

## 破坏性影响

当前**没有第三方 SDK 接入方**（已确认），所以这次删除对外部是零影响；仍按破坏性变更记录，便于以后发版说明与复盘。

- SDK：`ChatProject` / `ChatProjectsResource` / `client.chatProjects` / `chat_project_id` 已移除，新名是 `ChatGroup` / `ChatGroupsResource` / `client.chatGroups` / `chat_group_id`。将来若有接入方，这类删除是**编译期报错**，不是静默失效。版本号归 release 流程，本 PR 不动。
- 硬编码旧 REST 路径或旧字段的仓外集成：不存在（仓外只有历史部署数据库）。
- 已部署数据库：由迁移处理，数据不丢。

## 验收

- 旧路由 404；旧查询参数被忽略；响应里不再出现 `chat_project_id`（Python 与 Go 两侧）。
- 旧库启动后只有 `chat_groups` 表与 `sessions.chat_group_id` 列，没有 `chat_projects` 对象，分组数据完整。
- Python 全量、Go 包测试、前端 `typecheck` / `lint` / `test` / `api:update`+`api:check` 全过。
