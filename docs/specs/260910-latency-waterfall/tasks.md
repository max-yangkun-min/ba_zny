# 实施计划

一个非 draft PR，按 A–D 四个实现 commit 交付。每个阶段完成后跑该阶段相关的最小验
证；全局 lint/测试在最后统一跑。

- [x] 1. A：统一采集、持久化与投影
  - [x] core `agent_loop`：请求前同边界采样 wall+monotonic，结束结算
        `_started_at`/`_duration_ms`；`_stream_reset` 不再重置请求起点；新增
        `_timing_gap_*` 插入区间扣除；`llm:response:done` / `llm:content:done`
        payload 增加 `started_at`/`duration_ms`；工具写入 `_started_at`
  - [x] host `orchestrator/chat_retry.py`：强制压缩前后发插入区间信号
  - [x] host `orchestrator/chat.py`：root chat run 写 `run_timing` 注解（三条退出路径）
  - [x] host `_engine_fork_helper.py`：子运行 finally 写 `run_timing` 注解
  - [x] host `sessions/compaction/compactor.py`：compaction 条目 `data` 增加
        `started_at`/`duration_ms`
  - [x] host `projections/*`：`TurnProjection.duration_ms` 改可空、`ToolCallProjection`
        增加 `started_at`/`subagent_runs`；live 从 payload 取模型时长；history 从消息
        字段取；`run_timing` 注解合并到投影
  - [x] host `sessions/history.py`：`DETACHED_ANNOTATION_KINDS` 增补 `run_timing`
  - [x] host `sessions/manager.py`：缓存键改为文件签名
  - [x] 剥离列表：`llm/messages.py`、`compaction/token_budget.py`
  - [x] 同步 SDK/Go：`agent-client` projection schema 与 live/history reducer、
        `apps/web` schema 与 chat-store、两份 `AssistantTurnBlock`、
        `ba/internal/host/projections`
  - [x] 投影与 core 的定向回归（无首 token、失败、取消、重试 reset、工具串/并行）
  - _需求：1、2、3、4、5、13_

- [x] 2. B：瀑布投影与交互
  - [x] `agent/components/chat/latency-waterfall/records.ts` 纯记录映射
  - [x] `agent/components/chat/latency-waterfall/coordinates.ts` 四模式坐标与并集压缩
  - [x] `agent/components/chat/latency-waterfall/LatencyWaterfall.tsx` 概览、三泳道、
        拖选、缩放、平移、tooltip、键盘
  - [x] `DeveloperMessageList` 接入新瀑布（替换旧的 4 段 `DurationWaterfall`）
  - [x] 区间示例、闭区间端点、零域、非法输入的算法回归
  - _需求：6、7_

- [x] 3. C：记录表过滤定位与输入框插槽
  - [x] `DeveloperMessageList`：完整树建立 → 命中集合过滤 → 祖先保留 → 复合锚点深层
        定位 → TurnNavRail 解除过滤后再定位 → 空结果保留入口
  - [x] `ChatInput` 新增 `slotBelowActions`（操作行之下、卡片之内）
  - [x] `ChatView` 新增 `renderComposerStats`，仅 developer 模式渲染
  - [x] 页面注入统计容器（`agent/` 之外）
  - [x] 扩展构建与组件行为验证
  - _需求：8、9_

- [x] 4. D：全会话统计、API 与失效
  - [x] host `sessions/session_stats.py` 纯折叠 + metadata 快照加载
  - [x] `Engine.get_session_stats`
  - [x] `GET /api/sessions/{id}/stats`（沿用 `_get_readable_session`）
  - [x] `lib/session-stats-api.ts` + `hooks/use-session-stats.ts` + 统计容器组件
  - [x] 生命周期失效接线与乱序保护
  - [x] 核算例子、样本分母、压缩与 rewind 的折叠回归；REST 授权回归
  - [x] 真实 sandbox/浏览器桌面与窄屏验收
  - _需求：10、11、12_

- [x] 5. 收尾
  - [x] 三个内置子智能体对抗性审核（符合 issue、用户体验）
  - [x] 修复审核结论
  - [x] 全局 lint 与相关测试
  - [x] 提交、推分支、开非 draft PR（`Closes #2581`）

## 验收证据

- Python：`uv run pytest -n 4 --dist loadfile` 全量 5099 passed；5 个失败在本仓库
  base commit 上同样失败（`test_flexible_workspace`、`test_windows_compat`、
  `test_appmirrord_ensure`、`test_browserd_binary_restart` ×2），与本期无关。
- 新增回归：`tests/test_session_stats.py`（19）、`tests/test_session_stats_route.py`（6）、
  `tests/test_host_history.py::test_history_store_cache_invalidates_on_same_size_rewrite`、
  `tests/test_fork_pause_bubble.py`（run_timing 注解）、
  `tests/test_core_loop.py` / `tests/test_projection_builder.py`（新时序字段）。
- Web：`agent-client` 327 passed（含新增 4 条双通道时序用例）、`agent-react` 219 passed、
  `apps/web` 861 passed（12 个失败与本期无关，base 上同样失败）、
  `latency-waterfall/coordinates.test.ts`（14）、`developer-row-filter.test.ts`（6）。
- Go：`go build ./...` 与 `go test ./internal/host/projections/... ./internal/host/sessions/... ./internal/host/server/...` 通过。
- 浏览器实测（本机 8020 网关 + `render_mode` 开发者视图）：三泳道 6 条记录、四模式坐标切换、
  缩放、拖选过滤（"已按瀑布选区筛选 3 条记录" + 清除筛选）、点击子运行条展开折叠的祖先卡片、
  模型条定位到列表行、统计详情含主/子拆分与"耗时为累加口径"说明；普通视图无瀑布也无统计请求。
