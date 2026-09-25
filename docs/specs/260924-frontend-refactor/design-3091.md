# #3091 项目列表任务摘要聚合：短设计

跟踪：#3091（相关 #3057、#3063）。跨 Go 网关、OpenAPI 声明与内置 Web 两层，这里记接口、鉴权、计数规则和前端时序。

## 1. 问题

软件工厂项目列表（`/projects`、`/projects/list`）的卡片与「最近项目」只用到每个项目的任务状态计数，前端却对每个可见项目各发一次 `GET /api/agent-board/projects/:id/board-tasks`，每次都走 Python，拿回完整任务并逐条拼会话展示字段、运行摘要（读会话历史文件）。项目越多请求越多。

## 2. 接口

`GET /api/agent-board/board-task-summary`，只读，新增，旧接口不变。

```json
{
  "projects": [
    { "project_id": 7, "todo": 0, "running": 1, "review": 2, "done": 3, "archive": 0 }
  ]
}
```

- 每个可见项目一条，按 `project_id` 升序；没有任务的项目也返回，计数全为 0。
- 失败：未登录 401（与其他 Go 路由同一套鉴权失败格式）；数据库不可用 503。

## 3. 落点与鉴权

- 在 Go 网关内完成，不回调 Python：`ba/internal/host/agentboard`（只读查询）+ `ba/internal/server/agent_board_task_summary.go`（路由），登记在 `routes` 表里，`make routes` 生成对应的 nginx location。
- 身份：`auth.RequireAuthenticated`，与已迁到 Go 的用户设置等接口相同，和 Python 的 `get_current_user_id` 解析出同一个 user_id。
- 可见范围：照搬 `AgentBoardStore.list_for_member`——当前用户在 `agent_board_project_member` 里有行（创建者本身也是 owner 成员行），且排除任务容器（`owner_session_id` 非空）。这与 `GET /api/agent-board/projects` 返回的项目集合一致；`board-tasks` 的单项目读权限 `get_for_member` 也是同一张成员表。
- OpenAPI：FastAPI 仍生成 `/openapi.json`，在 `routes/go_schema.py` 加一条 fail-closed 声明（直连 Python 返回 404），Swagger 里可见。
- 多 worker / PG：纯读，不写任何表，不涉及启动期准备和跨进程锁。SQL 已在 SQLite 与 PostgreSQL 17 上实测。

## 4. 计数规则（与 Python 保持一致）

计数只依赖任务表的 `status` 列，不依赖会话历史：卡片上的「进行中 / 待评审 / 任务数」只看 status；`board-tasks` 里按会话历史现算的是运行进度文案和会话展示字段，列表卡片不用。需要对齐的两处：

1. **旧状态拼写**：按 `AgentBoardTaskStatus.from_db` 映射（`completed`→done、`unassigned`/`not_started`→todo、`in_progress`→running、`in_review`→review、`archived`→archive）。未知值计为 todo，与前端原来把未知状态当 todo 的做法相同。
2. **已完成自动归档**：Python 的 `list_tasks` 读列表时会把 `updated_at` 超过 2 天的 done 任务写成 archive。聚合接口不写库，只在计数时把这类任务算进 archive，结果与先读一次 `board-tasks` 后的状态相同。`updated_at` 按 `_parse_iso_datetime` 的规则解析（无时区视为 UTC，解析失败不归档）。两处阈值常量互相注释。

## 5. 前端

- `AppDevPage` 用一个 `useQuery(queryKeys.agentBoard.boardTaskSummary)` 替代 `useQueries` × N；卡片、统计、最近项目改读计数（`project-summary.ts` 的 `countTasks` / `countOpenTasks` / `summarizeTasks`）。
- 新鲜度：默认 30s。项目页收到 `agent-board:board-task:changed` 推送时，除原地写 `boardTasks` 缓存外，再把摘要标记过期（未挂载时不发请求），回到列表时重拉一次。此前两边共用 `boardTasks` 缓存是靠同一个 key，现在 key 分开了，靠这次失效保持一致。
- 项目页、看板面板、我的待办仍用原来的 `board-tasks` 完整列表，不受影响。

## 6. 验收

- `cd ba && go vet ./... && go test ./...`：可见性（自己的、协作的、他人的、任务容器、无任务项目）、旧状态拼写、2 天归档边界、无时区时间、无法解析的时间、未登录。
- 本地后端 + mock 登录打开 `/projects`：`GET /api/agent-board/projects/:id/board-tasks` 从 N 次降到 0，`GET /api/agent-board/board-task-summary` 1 次；同一批数据下聚合结果与逐项目 `board-tasks` 计数一致。
