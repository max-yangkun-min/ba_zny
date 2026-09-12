# 统一 agent loop 启动时的 append-only 上下文管理（#2539）

本目录记录 #2539 及其子项 #2540 / #2541 / #2542 的共享契约、设计与验收。
三个子项各自一个行为 PR/commit，共用本文档。

## 目标与边界

新的一次逻辑 agent loop 运行启动时，所有已注册 Context contribution 的
`load(ctx)` 并行执行；结果按固定 `(order, name)` 排序、按完整状态 revision
比较后 append 到历史；本次运行内冻结，工具轮次、LLM 重试、Steer、AskUser
作答续跑和压缩恢复都不重新加载。

不做：KB 自动召回、知识图谱、Memory V2 检索算法、通用 SessionWriter、
第三方 runtime 迁移、通知改造、生产部署或发版；不新增环境变量、SDK 版本
握手、Redis 或跨实例调度器。

## 共享契约

- 新逻辑运行 = 新的用户任务或后台唤醒；AskUser 作答续跑、父级等待子智能体
  后的续跑属于同一次运行。运行意图由 start/resume 入口解析，调用方不能传
  “已加载”布尔值绕过。
- `ContextLoadContext` 是启动时只读快照：session/user、loop/run/branch、
  启动原因、原始 message/query、该来源在当前分支和 loop 的 `previous_value` /
  `previous_content`，以及项目/solution/role/workspace 等只读描述。
- `load` 返回完整 Present / 明确 Absent / Unavailable。召回类来源没有 query
  时返回 `previous_value`；首次无 query、无旧内容则不注入。来源永远返回完整
  状态，统一层生成 snapshot 或 diff；目标 revision 基于完整状态而非 patch。
- 单来源失败/超时降级为 Unavailable（保留上一版），不取消其它来源；取消整个
  启动则取消未完成任务，迟到结果丢弃。
- 历史 append-only，不重写旧消息。`kind=context` 的 `data` 内部保存
  `full_content` / `update_format` / `baseline_revision`，`message.content`
  只保留实际给模型的 snapshot 或 patch。内部字段不进 live 事件、REST raw
  history、share 或 export。
- 普通视图（SDK / Web 普通 / Lite）隐藏 Context 变化，开发者视角可查来源、
  实际模型内容、revision 与错误。

## #2540 按运行启动并行纳管现有上下文与用户偏好

### 机制

- `PromptRegistry.context(...)` 新增 `load=` 与 `update_format=`，与旧 `render=`
  互斥；两者都表示“该来源的加载单元”，纯 renderer 只是没有 IO 的 load。
- `PromptAssembler.assemble_contexts(load_context, system=...)` 用 `asyncio.gather`
  并发执行所有来源，单来源 `asyncio.wait_for`（默认 5s，构造参数可注入），
  异常/超时映射为 `Unavailable("context-load-failed"/"context-load-timeout")`；
  输出顺序恒为注册顺序，与完成顺序无关。
- `ContextLoadContext.services` 是 host 每个运行构造一次的异步取数袋；provider
  只调用自己那一个 fetcher，不再从 chat 提前串行 IO。
- 运行冻结：`ChatOrchestrator._complete_prompt_assembly` 对
  `ask-user-resume` / `parent-continuation` 直接用历史 `full_content`
  重建 `frozen_contexts_from_values(prior)`，不再 load；历史缺少可恢复完整状态
  时才退回一次全新 load（进程重启后的明确降级）。
- `_refresh_system_prompt` 仍按 LLM 往返重建固定 system sections，但迁移后的
  动态来源已不在 `AssembleContext` 中，因此不会重新读取偏好、AGENTS、环境等。

### 迁移到 load 的来源

user-profile（原 `user:profile` system section）、runtime-environment-variables、
workspace-directory-tree、sandbox-description、runtime-connected-computers、
runtime-knowledge-bases、runtime-plugin-mcp-capabilities、
agent-instructions-chat-project；其余来源（platform-services/network-reach/
online-services/date-info/runtime-web-capabilities/working-directory/
skill-catalog/agent-instructions-solution|home|workspace-files）保留纯 renderer，
但仍作为同一并行加载单元执行。

`AssembleContext` 删除已迁移的动态字段；`workspace_tree_scan_failed` 的语义
保留在 `load_directory_tree` 里：扫描失败 = Unavailable（保留上一版），确认
为空才 Absent（允许 removed）。

### 统一 diff

`update_format="diff"` 的来源在“模型仍看得到基线”时发 `difflib.unified_diff`
patch，否则发全量。基线与可见性分开：可见性取 LLM 可见切片，基线取原始历史，
避免压缩把基线移出可见切片后模型拿到无法应用的 patch。现有 `form="diff"` 的
env / connected-computers / plugin-mcp / KB 仍是各自语义增量，不二次 diff。
本 PR 仅 `workspace-directory-tree` 启用统一 diff。

### 恢复与脱敏

- `data.revision` 改为完整状态的 canonical hash（不再对 published 文本取哈希）。
  旧会话 revision 不匹配时恰好重发一次全量快照，append-only。
- `previous_value/previous_content` 由 `ContextProjector.prior_state` 提供，按
  `loop_name` 隔离，child 不会串到 root。
- `emit_context_entry`、Go `entryMap`/`redactSharedContext`、Python
  `_ReadableHistoryView`/`_get_session_turns` 统一剥离内部字段。

## #2541 记忆、技能推荐、应用与知识库前缀迁入统一上下文

- 新增 `prompting/query.py:user_query(message)`：只取用户实际文本（字符串语义
  或 content parts 的 text），空白 / 图片-only / None 返回 None，不做归一化。
- 新增贡献：`memory`、`skill-recommendations`、`application-runtime`、
  `knowledge-base-notes`。召回类正文写明“根据 query「…」召回，不是新指令”，
  带来源；无 query 返回 `previous_value`；有 query 但空结果返回带 query 的
  “未召回相关资料”，避免把旧资料误标成新结果。
- 删除 `user_message_injections` 与 `_build_memory_reminder` /
  `_build_auto_search_reminder` 到用户消息的注入；用户 entry / display_message
  保持原文。
- memory 命中计数只在“本次新召回且实际进入首次 dispatch”时提交一次；Steer /
  AskUser / 工具轮次 / 传输重试 / 无 query 复用旧内容都不增加。

## #2542 接入 MCP App 状态更新并在下次运行纳入上下文

- 新增 `POST /api/sessions/{session_id}/mcp-apps/{source_id}/context` 与对应
  GET，BladeClient 提供 typed 方法；鉴权/ACL 复用现有 session MCP App 路由。
- `MCPAppContextStore` 按权威 source_id 保存最新完整状态与 revision，使用
  `expected_revision` CAS 与 request_id 幂等；写成功只返回 accepted，不追加
  Context、不广播 chat message、不调用工具。
- `prompting/builtin/mcp_app_context.py` 聚合当前会话所有有效 App 状态为一个
  完整快照（按 source_id 排序，块内带 card/source_id 与权威 plugin/server），
  每个新运行 load 一次；无 query 也读取。
- SDK 共享 AppBridge 在 `update-model-context` 处调用 BladeClient，成功以
  Server accepted 为准；普通 UI 不提示“已发送给智能体”，开发者视角区分
  accepted revision 与某次运行 projected revision。内置 Mock Center
  Connector 在每次成功读取数据集后把当前选择提交为模型上下文。
- #2538 合入后本项补齐了 `McpAppCard.onupdatemodelcontext` 的真实接线：
  文本/结构化内容有界校验 → 读当前 revision → `updateMcpAppContext`，
  409 冲突时重读一次 revision 后重提同一份状态（不重放历史队列）。

## 验证

- #2540：`host/tests/test_context_load_run.py`（并行屏障、固定顺序、超时/失败
  隔离、统一 diff、压缩回退全量、续跑不 load、emit 脱敏）+ 既有
  `test_context_projection.py`、`test_orchestrator_prompt.py`、
  `test_projection_context.py`、Go `ba/internal/host/projections` 与
  `ba/internal/server` 回归。
- #2541：fake source 捕获 query / 调用次数 / 模型输入；无 query、图片-only、
  child、两个用户/BizRole、命中计数与旧路径 grep 归零。
- #2542：CAS/幂等回归、真实现有 Mock Center App 与真实 sandbox/浏览器验收，
  记录 commit、制品 hash、离线条件与调用计数。

### ly-dev 端到端证据（2026-09-09）

完整报告：`ly-dev:/home/ly/artifacts/ba-e2e-2539-managed-context-20260909.md`。
隔离容器 `ba-e2e-2539`（host network `127.0.0.1:18020`）bind mount 本分支源码，
DeepSeek 官方 `deepseek-v4-flash`，真实 sandbox 镜像 `blade-sandbox:v0.0.27`。

- 首次运行发布 10 个 Context（顺序 = 注册顺序），用户 entry 正文就是原话、无平台前缀；
  `memory` / `skill-recommendations` 带 query 与来源，`user-profile` 带偏好。
- 运行间改偏好：旧运行条目 revision 不变，新运行发布新 `user-profile` / `memory` /
  `skill-recommendations`，模型复述新偏好。
- `.blade/history/session.jsonl` 内部有 `full_content` / `update_format`，REST
  `/messages` 已剥离。
- 真实 Mock Center 卡片（`source_id=1a08bedb…`）在浏览器里选择 legal 数据集后经共享
  AppBridge 提交状态：Server accepted 并持久化，未产生新 chat 回合；下一个新运行发布
  `mcp-app-context`，模型回答引用该状态。

环境依赖：ly-dev 的 sandbox 镜像 `v0.0.27` 里 `mcp2cli` 是 3.3.1、`mcp` 是 2.x，插件
wrapper 需要的 `mcp2cli 3.7.0+blade.2`（仓库 `docker/sandbox-images/default/mcp2cli/`
固定 wheel）与 `mcp<2` 在本次验收时临时装入沙盒；正式镜像需按
`docs/specs/260908-mcp2cli-artifact/` 把 wheel 装进 sandbox 镜像，这不是本 PR 的代码改动。
