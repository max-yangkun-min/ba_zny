# 三期全栈去冗余、双端 Projection 收口与零调用死代码清理方案

关联 Issue：[#4671](https://github.com/blade-hq/blade-agent/issues/4671)
关联前序：[#4647](https://github.com/blade-hq/blade-agent/issues/4647)（PR [#4648](https://github.com/blade-hq/blade-agent/pull/4648)）、[#4665](https://github.com/blade-hq/blade-agent/issues/4665)（PR [#4668](https://github.com/blade-hq/blade-agent/pull/4668)）
设计基线：`fa0c39426f`（`main`）
交付组织：**同一分支 `refactor/codebase-simplification-v3`，2 个正交原子切片各自独立实现 commit 并自验，汇总为 1 个非 draft PR 交付**。

---

## 0. 背景、核心原则与本期明确非目标

前两期简化已拔除一批跨语言热路径乒乓、持锁慢 IO、首屏重包泄漏与高危脆弱状态机。对最新 `main`（`fa0c39426f`）做全仓覆盖面扫描并经两轮源码级交叉审查收口后，本期聚焦 **零业务争议、零生产路径回归、严格可验证** 的两大纯减法切片（预计净减 **~15,300–16,500 LOC**）：

1. **切片 1（Go & TS 双端 Projection 死流式层与冗余管线收口，~4,200–5,200 LOC）**：删除 Go `ba/internal/host/projections/` 零生产调用的旧流式 `TurnState`/`OnEvent`/`PatchEnvelope` 机与 `store any` 反射层；将 TS `@blade-hq/agent-client` 的 `ClientProjectionBuilder` 瘦身为轻量临时流式/回放叠加器、删 `turn:start`/`turn:patch` 死管线，在连续 durable log 已结算终态的路径省去冗余 REST `/turns` 回拉，并将 `getSessionTurns` / `getSharedSession` 收敛到 Go 投影。
2. **切片 2（全仓核实 100% 零调用/零生产调用死代码清理，~11,100–11,300 LOC）**：删除前端 21 个早期军工/旅游/购物演示卡片组件及 1 个类型文件（5,067L，22 个注册名/别名，全仓零静态引用）、Go `ba/internal/` 下 28 个 Windows 文件（2,446L，23 非测试 + 5 测试）、Python 零生产调用的 `LocalSandboxProvider`（852L）、`intelligent-app/examples/components/` SHA-256 完全重复文件（1,784L）、Python 零星死代码（`chat_history.py` 死函数、`app_publish.py` 空转旧 `reconcile`/空数组缓存、`context_projector.py` 零调用 `project()`，~850–1,050L），以及 PA 100% 不可达的 6 个旧 `schedule_*` 工具注册、零生产调用的 `moveLayout` 与零调用工具函数（~150L）。

### 硬性不变量（所有切片无条件服从）

- **I-NO-NEW-STATE**：只做减法与直连，严禁新建数据库表、Alembic 迁移、状态枚举列、Go↔Python 内部 RPC 或环境变量。
- **I-STREAM-HISTORY**：WebSocket 流式输出与 REST `/turns` 历史加载产出一致的 `TurnProjection` 结果；`GET /api/version` 保持免鉴权公开可读。
- **I-SDK-COMPAT**：遵守 `CLAUDE.md` 与 `docs/specs/261118-sdk-beta4-compatibility/design.md`——不新增任何版本号校验；旧 beta.4 SDK 的 `event_format=raw` 由 Go `socketiogateway/runner_output.go` 继续保障；`@blade-hq/agent-client` 公开 API（`public-api.md`）签名、默认 `GET /api/share/{token}` 原始返回与 `credentials: "omit"` 保持兼容；公共 Socket 类型定义不破坏。
- **I-PA**：严守 `#4132` I1–I5（输入真实进入 runner 且重试不重复消费、运行/提问/恢复期间后续输入连续、工具与消息/附件持久发布、实时/历史/恢复终态一致、结果按持久请求/执行/问题归属）。
- **I-PY-LOOP**：Python 侧改动不得新增主事件循环阻塞或事务内慢 IO。
- **I-FIRST-SCREEN**：生产构建首屏静态依赖门禁（`web/scripts/check-first-screen-size.mjs`）继续通过。

### 本期明确非目标（严禁触碰）

以下内容已确认或经源码审查判定**不在本期修改范围内**，分别留待各自独立专项处理：
1. **待独立重设计的架构方向**：回放模式（`replay.py` 及其锚定的 Python `tool_host`/`socketio_chat_handlers.py`/`session_message_queue.py`）、持久/可续跑子智能体架构（`child_pause`/`child_resume`/`recoverChildren`）、结构化 Plan（`PLAN.yaml`/`meta:plan`/`update_plan`）与模型探测（`host/llm/probes.py`）。
2. **明确不碰的业务与高敏感运行态**：PA `event-subscriptions.ts`、PA 连接器补授权（`connector-cards`/`connector-recovery`/`feishu-forwarding`）、PA `mod-demo.ts`、Agent Board 看板、固定流程引擎（`workflow:run`/`host/resources/flow.py`）、`smart_bid`、前端 `HomeInput`/`ChatInput`/`MessageList` 与旧 Studio 路由、Go 核心运行态（`compaction`/`BgBash`/`chatqueue`）。
3. **经源码审查确认存在真实生产依赖/配置入口/存量兼容边界而移出本期的项**：
   - `ba/internal/pycompat/` 现存主链路调用（`model_history.go:248-264`、`sessions/reader.go:293-296`、`sessions/checkpoints.go:181-218`）与 `tool_meta.go` 工具结果内嵌 JSON 容错提取；
   - `host/llm/client.py`（`complete()` 生产主路径以 `_do_stream()` SSE 传输并由工具增量累加器构造结果，非流式仅为空流回退；`admin_model_probe.py` 亦直接依赖 `prepare_messages_for_request` 与 `Repair`）；
   - `host/tracing/` 与 `core/tracing`（`host/engine.py:86,165-168` 按环境变量调用 `create_tracing_provider()` 构造全部四个 provider，且 `docs/observability.md:52-67` 公开文档化 JSONL 配置）；
   - `server/search_index_runtime.py`（Go `search.go:449-518` 当前仅检测待索引文件并返回 `indexing`，尚无独立文件索引构建器）；
   - `server/routes/app_cli.py`（按执行隔离的不可变 CLI/context 地址保护跨轮后台 shell/脚本路径解析与 `BLADE_APP_CONTEXT_FILE`）；
   - `host/instructions/` `_RUNTIME_BATCH_SCRIPT`（跨机沙盒下承担单 RPC 根锚定安全读取）；
   - `server/services/app_publish.py` Dockerfile heredoc 安全校验与 `routes/published_apps.py` 全部 4 条已注册路由合同；`server/prod_solution_store.py`；
   - PA `work-store.ts`/`watchdog.ts`/`record_reflection`、`debug` 表与 `taskProgress`/`browser_eligibility`/`redactPushUrls`、`record_activity` 提示词、`deliverCommand`/取消状态机，以及存量执行收尾与历史终态读路径（`store.ts:523-540` `pa:background-resume`、`engine.ts:210-217,314-318` & `tools.ts:86` `role='display'|'title'` 退役收尾、`ledger.ts:252` `merged` 历史读）。

```mermaid
flowchart TB
  subgraph S1["切片 1：Go & TS 双端 Projection 瘦身 (~4.2k-5.2k LOC)"]
    S1A["Go projections: 删零调用 TurnState/OnEvent/PatchEnvelope<br/>删 store any 反射层，保留 pycompat 主链路与 tool_meta 内嵌语义"]
    S1B["TS agent-client: 瘦身 ClientProjectionBuilder 保留临时与回放路径<br/>删 turn:start/patch 死管线 + 安全条件免多余 /turns 重拉 + share?format=turns"]
  end

  subgraph S2["切片 2：全仓核实 100% 零调用死代码清理 (~11.1k-11.3k LOC)"]
    S2A["Web: 删 21 个零静态引用演示卡组件及 1 个类型文件 (5,067L · 22 注册名)<br/>验证 CardRenderer 未知类型降级"]
    S2B["Go ba/: 删 28 个 Windows 文件 (2,446L)<br/>保留 Darwin/Unix 与 x/sys/unix"]
    S2C["Python: 删 local.py (852L) / 重复示例 (1,784L) /<br/>chat_history 死函数 / app_publish 空转 reconcile / context_projector.project"]
    S2D["PA: 删 6 个不可达 schedule 工具 / moveLayout (85L) /<br/>4 个零调用辅助函数 / 过时 AGENTS.md.j2 L5 文案"]
  end
```

---

## 1. 切片 1：Go & TS 双端 Projection 死流式层与冗余管线收口

### 1.1 代码基线与消费者核查
- **Go 侧（`ba/internal/host/projections/`）**：
  - 全仓非测试生产入口仅 2 处：`server/history_handlers.go`（`FromHistory` → `NewHistoryReducer`）和 `server/runner_log_subscription.go`（`NewHistoryReducer` + `EventsFromRecord`）。
  - `builder.go` 中 `TurnState`（`state.go`）、`streamBuffers`、`PatchEnvelope`、`OnEvent`、`OnEventData`、`OnRecordWithError`、`FlushPendingDeltas`、`Bootstrap`、`RegisterSpecialHook`、`FromHistoryWithEvents` 在非测试代码中无外部生产调用；仅 `history_reducer.go:91-110` 内部经 `b.OnEventWithError` 处理两处归约。
  - `builder.go:1511-1895` 的 `store any` 反射层（~380L）仅接受具名历史输入。
  - **必须保留**：`ba/internal/pycompat/` 全部现有生产调用方（`model_history.go:248-264`、`sessions/reader.go:293-296`、`sessions/checkpoints.go:181-218`）、`tool_meta.go` 对工具结果内嵌 JSON 字符串的提取与清理语义、`child_pause.go` 活动投影的持久解析与显示语义。
- **TS SDK 侧（`web/packages/agent-client/src/shared/projection/` + `session/` + `resources/sessions.ts`）**：
  - 新 SDK 固定订阅 `event_format: "log"`（`agent-session.ts:594,2146`、`hub.ts:351`）。
  - 实际到达新 SDK 的事件面包含：持久记录投影（`log:record` 含 `turn:snapshot` 及 `run_end`/压缩终态/子智能体回答等控制项）、临时流式事件（`runner_log_subscription.go:523-657`：`loop:turn`、`llm:stream:reset`、`llm:content:delta`、`llm:thinking:delta`、`llm:tool_call:created`、`llm:tool_call:arguments:delta`、`compaction:start/error/abort`、`bg:started`）、工作流与回放事件（`workflow:log`/`workflow:step`、`replay:start`/`replay:end`/`replay:state`、`llm:response:done`、`tool:result:done`、`workspace:changed`）以及独立终态通知（`log_subscription.py:27` `replay:end`、`chat_stop_waiting.go:67-70` 暂停后停止广播）。
  - `turn:start`、`turn:patch` 后端零发送者；`turn:end` 仅面向旧 `event_format=raw`（`runner_output.go:91`）；`task:synced` 仅在 Python `_engine_helpers.py:863` 有发送 helper。
  - `GET /api/share/{token}`（`server.go:1207-1221` + `export_share.go:154-175,209`）当前在授权、过期、workspace 检查后组装活动分支与 annotations 原始记录、脱敏并改写图片引用；`getSharedSession(token)`（含 `credentials: "omit"`）与 `getSessionTurns(sessionId)`（`resources/sessions.ts:905-927`）在 `public-api.md` 中公开，内置 Web 的导出、会话对话框（`SessionActionDialogs.tsx:94,200`）与方案预览（`SolutionGeneratePreviewPanel.tsx:80`）有真实调用。

### 1.2 简化设计
1. **Go `projections` 收口（预计净减 ~2,000–2,400 LOC）**：
   - 删除零生产调用的 `TurnState`（`state.go`）、`streamBuffers`、`PatchEnvelope`、`OnEvent`/`OnEventData`/`OnRecordWithError` 流式分支、`FlushPendingDeltas`、`Bootstrap`、`RegisterSpecialHook`、`FromHistoryWithEvents`，以及 `tool_blocks.go`/`builder_helpers.go`/`child_pause.go` 中仅服务 `*TurnState` 的死分支。
   - `history_reducer.go:91-110` 改为直接调用归约 helper，严格保持返回投影、错误与 touched turn 集合不变。
   - 将 `store any` 反射层替换为具名结构体 `HistoryInput`。服务端校验并选择分支，以 `Entries`、`AllEntries`、`Annotations` 和 `BranchSelected` 传入归约器，所属子日志归入 `AllEntries`。
   - **不动**：`pycompat` 生产调用路径、`tool_meta.go` 内嵌 JSON 提取与清理语义、`child_pause.go` 持久投影语义。
2. **TS `agent-client` 投影、分享与 `AgentSession` 收口（预计净减 ~2,200–2,800 LOC）**：
   - **瘦身 `ClientProjectionBuilder`**：保留全部临时流式叠加（`loop:turn`、`llm:*`、`compaction:start/error/abort`、`bg:started`）、回放叠加（`llm:response:done`、`tool:result:done`、`workspace:changed`）与 `workflow:*`/`replay:*`/子智能体回答快照替换（`agent-session.ts:1315-1320`）的 UI 到达路径；删除 `event_format: "log"` 下已完全由 Go `turn:snapshot` 权威覆盖且无临时发送源的重复 durable handler（`onMemoryInject`、`onContextEntry`、`onModeChange`、`onPlanStatusUpdate`、`onAgentStart/End`、`onBgTasksCompleted`、`onAskUserAnswer`、`onChildPause`、`onUserMessage`、`onPostChatFollowup`、`onToolUi/Bridge/Approval` 等及关联 `context.ts` / 跨循环 Map）。
   - **删除不可达 RAF 补丁管线**：删除 `agent-session.ts`、`state.ts`、`hub.ts` 中新 SDK 永不触发的 `turn:start`/`turn:patch` 处理、`pendingTurnPatches` RAF 队列与 `applyTurnPatch`；**保留** `socket-events.ts` 公共类型定义与 Go 侧 `runner_output.go` 的 beta.4 `raw` 兼容。
   - **终态 REST 回拉**。正常追加由 `Writer` 按高水位逐条递增，`RunnerLogReader` 保留空 envelope。旧历史和 truncate 可合法跳号。SDK 复用 `LogCursor` 的序号与 epoch，仅增加一个连续性布尔值。跳号、撤回、换 epoch 后，在该游标实例中继续沿用原回拉。已 seed 或从第一条连续接收时，可在收到持久 `run_end` 自带的 `completed` `chat:end` 后省略本次回拉，允许起止和完成快照分批到达。裸终态、回放、补播或重连、待处理替换、乐观用户轮、压缩活动或同批压缩事件仍走原有回拉路径。
   - **统一 `getSessionTurns` 与 `getSharedSession` 到 Go 投影**：
     - `GET /api/share/{token}` **默认响应 100% 不变**（当前默认返回脱敏后的原始记录数组，保障旧 beta.4 SDK）；新增 `?format=turns`，在**同一 token 校验、过期检查、workspace 检查、脱敏裁剪边界内**调用 Go `HistoryReducer` 产出投影，返回固定 JSON 形状 `{ turns: TurnProjection[] }`（若需附带额外字段须逐一显式列出），并对投影内所有嵌套图片引用执行与原始路径等价的分享 URL 改写（包含隐藏 Context、活动分支与 annotations 规则，用对照 fixture 锁死等价性）。
     - `getSessionTurns(sessionId)` 改为分页拉取 Go `/api/sessions/{id}/turns`（明确按 cursor 顺序拼接、按 `turn_id` 去重与完整性断言，保持 `public-api.md` 签名不变）。
     - `getSharedSession(token)` 请求 `/api/share/{token}?format=turns` 并**保持现有 `credentials: "omit"`**，直接消费服务端返回的 `turns` 字段（明确该 SDK 版本要求支持 `?format=turns` 的服务端部署）。
     - 将持久归约断言移入 Go 历史测试，并用 Go `RunnerLogReader` 生成 SDK 多路径夹具的持久事件，以独立 Go `/turns` 响应作对照。Context 专项同样对照这两个实际 Go 入口，临时叠加和回放继续由 SDK 验证。移除 `shared/projection/history.ts`。

### 1.3 组合验收点
- Go `projections` 现有历史 fixture（含 `_meta.bridge`/`_meta.ui` 内嵌 JSON、`child_pause`、模型历史）迁移前后可观察输出完全一致；
- 落后 REST 响应与新快照交错、跨页较旧 turn 工具结果、同连接终态后压缩、回放播放中重连、暂停后停止广播、`log:retract`（rewind/分支切换）、子智能体回答替换快照；
- 旧 beta.4 `event_format=raw`（`socketiogateway/runner_output_test.go`）与默认 `/api/share/{token}`（及新格式 `credentials: "omit"`）零退化；
- 四类消费方验证：内置 Web（导出/会话对话框/方案预览）、浏览器扩展、嵌入式 `<blade-chat>` 与 PA（读取请求与执行终态，守住 I4/I5）。

---

## 2. 切片 2：全仓核实 100% 零调用/零生产调用死代码清理

### 2.1 清理清单与明确保留边界

| 子项 | 清理对象与精确体量 | 保留边界与迁移处理 |
|---|---|---|
| **2A. Web 21 个早期演示卡片组件** | 删除 `web/apps/web/src/agent/components/card/cards/` 下 **21 个**演示卡片组件（连同 `kill-chain-types.ts` 共 **5,067 LOC**）及 `register.ts` 中对应的 **22 个**注册名/别名：<br/>• 11 个军工推演组件及 1 个类型文件（4,068L）：`kill-chain-card`（+`kill-chain-types.ts`）, `comprehensive-analysis-card`, `damage-effect-card`, `reflection-optimization-card`, `simulation-event-card`, `survival-effect-card`, `resolution-modifications-card`, `resolution-summary-card`, `experience-card-with-options`, `execution-order-card`, `conflict-detection-card`（注册名 `gis-conflict-detection`）<br/>• 10 个旅游/购物/计数器组件（999L）：`order-status-card`, `product-recommendation-card`, `shopping-list-card`, `travel-itinerary-card`（含别名 `travel-plan`）, `flight-card`, `attraction-card`, `restaurant-card`, `hotel-card`, `destination-card`, `counter` | 仓内 Go/Python 后端、内置技能、Solution、前端页面与单测对上述 22 个注册名 **零静态引用**（用户已确认可删）。<br/>• **保留**：通用卡片 `map-card`、`cite-card`、`diff-card`、`patch-card` 及 `CardRenderer`/`cardRegistry` 壳子。<br/>• **数据驱动降级验收**：确认 `CardRenderer.tsx:117` 在历史/分享/外部 payload 携带已移除 `card.type` 时安全降级（不抛异常、不白屏），并补单测固定该降级呈现。 |
| **2B. Go `ba/internal/` 28 个 Windows 文件** | 删除 `ba/internal/` 下全部 **28 个** `*_windows*.go`（23 个非测试 + 5 个测试，合计 **2,446 LOC**，含 `mutate_windows_native.go` 946L、`open_session_windows.go` 312L、`open_safe_windows.go` 155L、`open_windows.go` 147L 等） | `ba/` 仅构建 Linux 服务端交付产物（`.github/workflows/ci.yml:176,227`），Windows 桌面构建仅编译独立模块 `blade-cli`（`.github/workflows/desktop-windows.yml:60`）。<br/>• **保留**：macOS（Darwin）本地开发构建、Unix 实现与 `golang.org/x/sys/unix`；仅删除不再使用的 `x/sys/windows` 代码引用（`go.mod` 依赖变更由 `go mod tidy` 客观决定）。 |
| **2C. Python `LocalSandboxProvider`** | 删除 `host/src/blade_agent/host/sandbox/local.py`（770L）与 `_windows_process_tree.py`（82L）= **852 LOC** | 生产代码 **零实例化**，且违背 `CLAUDE.md`「智能体始终运行在沙盒」。<br/>• **保留**：将 `DEFAULT_MAX_PIPE_CAPTURE_BYTES` 迁至 `host/sandbox/protocol.py` 供 `session_runtime.py:25` 导入。<br/>• **测试迁移**：替换 `tests/_helpers/fake_sandbox.py`、`tests/test_grep_enhanced.py`、`tests/test_session_isolation.py:9-13` 对 `LocalSandboxProvider` 的依赖，区分真实路径隔离断言与纯 fake 断言，不降级覆盖。 |
| **2D. `intelligent-app` 重复示例文件** | 删除 `host/src/blade_agent/host/solutions/builtin/app-dev/skills/intelligent-app/examples/components/` 下与可运行示例 SHA-256 完全一致的重复 TSX/CSS 文件 = **1,784 LOC** | 同提交逐文件更新 `intelligent-app/SKILL.md:94,102,162` 的路径与单文件复制说明，确认所有引用路径均指向对应示例目录中存在的唯一源文件且随 Skill 一起打包交付。 |
| **2E. Python 零星退役死代码** | ① `host/orchestrator/chat_history.py`（~250–300L 死函数）；<br/>② `server/services/app_publish.py` 空转旧 `reconcile` 与空数组缓存（~250–350L）；<br/>③ `host/prompting/context_projector.py` 零生产调用的 `project()` 与格式化方法（~350–400L） | • **`chat_history.py`**：保留 `_emit_and_persist_tool_bridge` 及 `_persist_runtime_entry` 传递闭包（L167–231）与 `tests/test_image_assets.py:311` 使用的图片辅助，仅删零引用旧循环函数；<br/>• **`app_publish.py`**：**完整保留 `routes/published_apps.py` 全部已注册路由合同**——退役端点包括发布（L45）、详情 `get_app()`（L80–92，经 `services/app_publish.py:2452-2454,2551-2554` 返回退役错误）、日志（L104）与撤回（L119），并保留该 router 的列表/统计端点及 `services/app_publish.py:2317-2329` 中真实的 analytics/Blade OS 合并逻辑；仅删除空转 `reconcile()`（及 `app.py:477` / `services/app_publish.py:2323,2456-2483` 调度链）、缓存空数组的 `_list_deploys_cached` 准备路径以及按调用闭包确认无活调用方的旧 manifest/snapshot 死代码（不动 Dockerfile heredoc 安全校验）；<br/>• **`context_projector.py`**：保留 L119–275, 370 的共享状态读法、常量与修订算法，按引用闭包删 `project()` 与格式化函数，并将 `test_topic_asset_runner.py:137`、`test_orchestrator_engine.py:1108` 中有价值的 Context 契约转到现生产路径。 |
| **2F. PA 100% 不可达死代码** | ① `apps/personal-agent/server/tools.ts:412-422` 6 个未进任何角色白名单的旧 `schedule_*` 工具注册项（`schedule_list`, `schedule_get`, `schedule_start`, `schedule_renew`, `schedule_delete`, `schedule_runs`）；<br/>② `apps/personal-agent/shared/mod-layout.ts:342-426` 零生产调用的 `moveLayout()`（85L）；<br/>③ `store.ts` 零生产调用 `markPushesRouted()`、`capability()`，`message-content.ts:21-37` `parseAttachments()`，`input-time.ts:50-55` `inputTimeContext()`；<br/>④ 修正 `solution/roles/main/AGENTS.md.j2` L5 过时的「Context 提供用户定时任务、在途工作」文案（合计约 **~150 LOC**） | **明确全部保留与测试迁移**：<br/>• `query_work_records` 现有全部查询分支（含 `schedules`/`schedule`/`schedule-runs`）；<br/>• `conversationTools` 测试入口；<br/>• `store.ts:523-540` `pa:background-resume` 存量继续边判定（`schedule-timeline.test.ts:108-116`）；<br/>• `engine.ts:210-217,314-318` 与 `tools.ts:86` `role='display'|'title'` 存量执行退役收尾；<br/>• `ledger.ts:252` `merged` 历史读与 `tests/mod-layout.test.ts` 中被生产使用的共享布局 helper 不变量；<br/>• 删除 `capability()` 与 `inputTimeContext()` 时同步迁移仍在调用它们的测试（`tests/workflow.test.ts:406,445`、`tests/delegation-user-source.test.ts:19`、`tests/input-time.test.ts:7-12`），保留凭证退役与时间上下文断言覆盖；<br/>• PA 其余全部运行态（`work-store`/`watchdog`/`debug`/`record_activity`/`event-subscriptions`/`connector-*`/`mod-demo`）。 |

---

## 3. 验收矩阵与交付闭环

每个切片独立 commit 并完成对应验证，整体 PR 合并前须完成跨层联调与证据登记（下表预留交付时由实现者补齐实际 commit 与结果）：

| 切片 | 关键必测组合与验证命令 | 预期结果 / 覆盖范围 |
|---|---|---|
| **切片 1（Go & TS Projection）** | ① `cd ba && go vet ./... && go test -race ./internal/host/projections/... ./internal/server/... ./internal/socketiogateway/...`<br/>② `cd web && pnpm lint && pnpm typecheck && pnpm api:check && pnpm --filter @blade-hq/agent-client gen:types:check && pnpm --filter @blade-hq/agent-client test && pnpm --filter @blade-hq/agent-react test && pnpm --filter web test`<br/>③ 跨消费方核验：内置 Web 导出/预览、浏览器扩展、嵌入式 `<blade-chat>`、PA `AgentSession` 终态读取 | Go 历史 fixture 输出一致；`stream == history`、落后响应与新快照交错、跨页较旧 turn 工具结果、回放播放中重连、暂停后停止广播、`log:retract`、压缩终态、子智能体回答替换全部通过；beta.4 `raw`、默认 `/api/share/{token}`、新格式 `?format=turns`（含 `credentials: "omit"` 与嵌套图片改写）与 `GET /api/version` 零退化 |
| **切片 2（全仓 100% 零调用死代码）** | ① `cd web && pnpm --filter web build && node scripts/check-first-screen-size.mjs`<br/>② `cd ba && go vet ./... && go test -race ./internal/host/... ./internal/runner/... ./internal/server/...`<br/>③ `uv run ruff check` + `bash scripts/update_python_routes_export.sh --check` + 定向 pytest（`test_grep_enhanced.py`, `test_session_isolation.py`, `test_app_publish_service.py`, `test_image_assets.py`, `test_topic_asset_runner.py`, `test_orchestrator_engine.py`）<br/>④ PA：`cd web && pnpm --filter personal-agent exec tsc --noEmit` + `cd apps/personal-agent && node_modules/.bin/tsx --test tests/*.test.ts` + `uv run pytest -q -n 0 --run-process --timeout=180 tests/test_pa_wait_real_path.py` | 生产 Web 冷启动与首屏静态闭包门禁通过；`CardRenderer` 未知 `card.type` 降级单测通过；Darwin/Linux Go 构建与单测通过；`python_routes.json` 导出一致、`published_apps.py` 全部 4 条路由（含 `get_app()`）退役合同不变；`intelligent-app/SKILL.md` 引用路径有效；PA 全量单测与真实主链路 I1–I5 全绿 |

> **实施阶段强约束**：
> - 所有切片遵循 `CLAUDE.md`「本地验证为主」，在最终 PR 正文记录验证 commit、命令、结果和未覆盖项；
> - 本期不新增任何数据库表、状态枚举、内部 RPC 或环境变量，不提前关闭主 issue，待 2 个切片全部实现、验证并随整体 PR 合并后再关闭。

### 3.1 切片 1 验证记录

验证基线为 `fa0c39426f`，验证范围为本切片的提交内容。

| 验证 | 结果 |
|---|---|
| `go vet ./...` 与 `go test -race ./internal/host/projections/... ./internal/server/... ./internal/socketiogateway/...` | 通过。包含旧 raw gateway、默认分享以及新分享投影媒体和 Context 安全边界。 |
| `pnpm lint`、`pnpm typecheck`、`pnpm api:check`、`pnpm --filter @blade-hq/agent-client gen:types:check` | 通过。lint 有 18 条警告。 |
| `pnpm --filter @blade-hq/agent-client test`、`pnpm --filter @blade-hq/agent-react test`、`pnpm --filter web test` | SDK 666 通过、3 跳过，React SDK 1034 通过、21 跳过，内置 Web 1282 通过。Go 生成的连续独立终态帧只产生引导期一次历史请求，跳号、retract、换 epoch、裸广播、重连、回放、压缩用例保留终态刷新。 |
| `tests/test_runner_history_parity.py::test_routed_context_raw_event_matches_history_projection` | Go `/turns` 与日志源对照通过。 |
| 扩展构建和 `test:unit`，以及 `<blade-chat>` 构建和 `tests/embed.spec.ts` | 扩展 38 个 Node 断言、3 个侧栏 SDK 契约用例通过。嵌入宿主 20 个浏览器用例通过，使用本地协议夹具。 |
| `tests/test_pa_wait_real_path.py` 的 `test_pa_session_continuity_real_path`、`test_pa_economical_compaction_real_path` | 真实链路 2 项通过，覆盖持续输入和压缩终态。 |
| 内置 Web 分享、会话导出和方案预览 | SDK 分享和分页契约、Go 分享 HTTP、Web 全量单测通过。三条 UI 路径未逐一做真实浏览器点验。 |

### 3.2 切片 2 验证记录

验证基线为 `c4bbaf9f23`。2A 按该提交中的实际清单计数，删除 21 个组件和 1 个类型文件，对应 22 个注册名（含 `travel-plan` 别名）。

| 验证 | 结果 |
|---|---|
| `pnpm --filter web build`、`node scripts/check-first-screen-size.mjs`、`CardRenderer.test.tsx` | 通过。首屏静态闭包 3.70 MB，旧 `travel-plan` 安全降级。新 Chromium 上下文冷加载生产登录页成功，登录接口使用本地夹具。 |
| `go mod tidy`、`go vet ./...`、`go test -race ./internal/host/... ./internal/runner/... ./internal/server/...`、Darwin `go build ./...`、`GOOS=linux GOARCH=amd64 go build ./...` | 通过。删去 `ba/internal/` 的 28 个 Windows 文件，Darwin/Unix 实现和独立 blade-cli Windows 源码保留。 |
| `uv run ruff check`、`bash scripts/update_python_routes_export.sh --check`、§3 定向 pytest 及相关迁移用例 | 通过。定向回归 440 项，另有 sandbox fixture 相关回归 121 项。会话隔离断言保留，Context 测试改从持久记录和现行装配入口验证。发布路由导出一致，4 条退役路由、列表/统计、analytics 与 Blade OS 合并、Dockerfile heredoc 校验均保留。 |
| `intelligent-app/SKILL.md` 路径与长度检查 | 8 条示例路径均存在，5 个重复文件由 runnable 示例中的同内容文件承接。带行号 10,185 字符（未计 checksum）。 |
| `pnpm --filter personal-agent exec tsc --noEmit`、`tsx --test tests/*.test.ts`、`pytest -q -n 0 --run-process --timeout=180 tests/test_pa_wait_real_path.py` | 通过。PA 单测 607 项，真实链路 12 项。`query_work_records`、`pa:background-resume`、`display`/`title` 退役收尾及 `merged` 历史读均保留。 |
