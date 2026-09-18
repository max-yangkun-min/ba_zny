# 任务拆分（#2722）

一个实现分支、一个非 draft PR。按「Server → SDK / React 接线 → 内置 Web 与整体验收」组织
阶段性 commit。

## 1. Server：目录 + 定位

- [x] `JsonlHistoryStore`：`all_entries(materialize_external=False)`、`read_externalized()`、
      `entry_exists()`。
- [x] `routes/sessions.py`：`from_entry_id` 参数与切片、404/409/400 三种错误、`limit` 不参与定位。
- [x] `routes/sessions.py`：`GET /{session_id}/turn-index` 与内部提示判据（与前端逐条对应）。
- [x] `ba/internal/server/server.go`：`route.pythonQueryParam`、`ownsRouteIn` 回落、
      nginx map/location 生成；重新生成两份 conf。
      **已于 #2865 回退**：定位的切片与校验搬进 Go handler，`pythonQueryParam` 机制连同
      `$ba_sessions_turns` map 一起删除，两份 conf 重新生成。Python 侧实现保留作为行为参照，
      只在直连 uvicorn 的部署下服务。
- [x] 测试：`tests/test_server_sessions_routes.py`（目录 + 定位）、
      `ba/internal/server/server_test.go`（归属与生成产物）、`tests/test_cluster_nginx_config.py`
      （生成产物与 Python 注册）。

## 2. SDK / React 接线

- [x] agent-client：`SessionTurnsQuery.fromEntryId`、`getSessionTurnIndex`、
      `AgentSession.locateEntry` / `loadTurnIndex`、`SessionRuntime.fetchTurnIndex`。
- [x] agent-react：`useTurnNavigation`（滚动 / 加载态 / 高亮唯一实现）、`latestUserSpeechEntryId`、
      `TurnNavRail`、`MessageList` / `ChatSurface` / `AgentChat` 接线、样式、公共面导出。
- [x] 测试：hook 时序、轨道组件、MessageList 接线。

## 3. 内置 Web 与整体验收

- [x] `session-store.locateHistoryWindow`；`api/sessions.getSessionTurnIndex`。
- [x] `MessageList`：目录驱动的轨道、`revealEntry` / `beforeSeek`、删除旧 `handleSelectTurn` 与
      `animateScrollToTurn`、`app.css` 高亮镜像。
- [x] `message-list-blocks.latestUserSpeechEntryId`。
- [x] 测试：轨道条目来源、点已加载不请求、点未加载一次请求、失败可重试、分享页兜底。
- [x] 全量验证：`uv run pytest`、`go test ./...`、`make routes` 无 drift、
      `pnpm -r typecheck`、三个包的测试、`pnpm api:check`、生产构建。

## 验证证据（随 PR 记录）

- 后端：目录 5 条 + 定位 5 条用例通过；Go 归属/生成用例通过；Python 部署配置用例通过。
- SDK：agent-client 336 → 全绿；agent-react 新增 hook / 轨道 / 接线用例，全绿。
- 内置 Web：MessageList 轨道用例覆盖五条端到端接线；改动前既有失败集不变。
- 路由实测：带 `from_entry_id` 的 `/turns` 落到 Python（Go 侧用例与生成的 nginx map 双向钉住）。
