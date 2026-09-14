# Context 注入策略 refresh / once（#2715）

本目录记录 #2715 的统一注入策略：字段、状态转移、竞态边界与验证。
#2716（Solution 预加载 Skill 正文）、#2717（KB Context）消费本能力，不在本 PR 实现。

## 目标与边界

现有 contributor 已经共享一个 `ContextProjector` 三动作状态机，但没有统一的"允不允许再次注入"的声明：
`refresh` 行为隐含在 revision 比较里，`once` 根本无法表达。本次把这件事显式化成注册项上的一个字段，
并把"为什么又注入了一次"变成模型可见 + 机器可读的稳定原因。

不做：任何业务来源专属的 Engine 状态、Solution 预加载 Skill/KB 迁移、监听外部 KB 或文件变化、
新增环境变量、新状态机或新编排层。前端与 SDK 不改：策略只影响后端投影决策，历史条目形状不变。

## 新增字段与词表

| 位置 | 字段 | 说明 |
|---|---|---|
| `prompting/types.py` `ContextContribution` | `injection_policy: Literal["refresh","once"] = "refresh"` | 注册时的声明，默认保持现有行为 |
| `prompting/registry.py` `PromptRegistry.context()` | `injection_policy=` | 注册入口；同时校验 `update_format`，拼错的策略不再被静默接受 |
| `prompting/types.py` `AssembledContext` | `injection_policy` | `PromptAssembler` 从 contribution 带上，供 Projector 决策 |
| `prompting/types.py` `ContextTrace` | `injection_policy` | 进入 assembly trace（`/debug` 的 `decision_trace.assembly`），每个来源可追踪 |
| `prompting/types.py` `ProjectedContext.reason` | `ContextUpdateReason` 字面量 | 机器可读原因，落在历史条目 `data.reason` 与 projection trace 里 |
| `prompting/context_projector.py` `PriorContextState` | `history_identities` | 该分支上出现过的 source identity 集合（含被压缩折叠的） |

`ContextUpdateReason` 取值：

- 发布原因：`initial`（首次）、`changed`（上一版不再适用）、`rehydrated`（历史基线恢复）、`restored`（显式移除后再次出现）
- 未发布原因：`unchanged`（revision 相同）、`once-consumed`（once 已注入，本轮的不同内容被抑制）、
  `unavailable`（本轮 load 失败，保留上一个成功值）、`already-removed`（移除标记已存在）、`removed`（本次写出移除标记）

## 状态转移

一次 logical loop 里，每个来源按 `(kind, key)` 在模型可见切片里找到自己的最新条目，然后：

| 本轮结果 | 可见条目 | refresh | once |
|---|---|---|---|
| `Absent` | 无 | 不出声 | 不出声 |
| `Absent` | published | `removed`（写移除标记） | `removed` |
| `Absent` | removed | `retained` / `already-removed` | 同左 |
| `Unavailable` | 无 | `retained` / `unavailable` | 同左 |
| `Unavailable` | published 且保留到上一成功值 | `retained` / `unavailable` | 同左 |
| `Unavailable` | 无可见条目且保留到上一成功值 | `published` / `rehydrated`（把上一成功值恢复回可见历史，失败留在 `errors`） | 同左 |
| `Present`（revision 相同） | published | `retained` / `unchanged` | `retained` / `unchanged` |
| `Present`（revision 不同） | published | `published` / `changed` | `retained` / `once-consumed` |
| `Present` | removed | `published` / `restored` | `published` / `restored` |
| `Present` | 无，identity 出现在历史 | `published` / `rehydrated` | `published` / `rehydrated` |
| `Present` | 无，identity 从未出现 | `published` / `initial` | `published` / `initial` |

要点：

- `once` 只抑制"模型已经看得见同一 identity 的成功注入"这一种情况；`Absent` 和 `Unavailable` 都不算成功，
  既不写历史也不消耗策略，下一个 loop 仍会重新 load、必要时重新注入。
- `once` 不绕过撤回语义：显式移除（`Absent`）照常写移除标记，之后再次 `Present` 按 `restored` 发布。
- 压缩把条目折出可见切片后，两种策略都会用当时的 assembly 值重新发布（`rehydrated`）——
  #2716 要求的"压缩丢失可见正文时恢复"正是这条路径。
- `once` 的发布只发生在模型可见历史里没有该 identity 时，所以 `update_format="diff"` 的 once 来源实际总是发全量。
- 同一次投影里两个 contribution 声明同一个 `(kind, key)` 时（身份本应互不相同，这是 260827 的约定）：
  `once` 只发布 order 在前的那一个，后一个记 `once-consumed`——历史里还没有条目，这一步不能只看 prior；
  `refresh` 行为不变，各自按 order 发布，后一条的正文声明取代同 key 的前一条快照。
- 失败保留（`Unavailable`）是**两种 policy 共用的一条规则**，不因策略改变：条目还看得见就原样保留（`unavailable`），
  已经折出可见切片就把上一成功值恢复回去（`rehydrated`，revision 不变、不写新内容）。因此一次失败恢复之后，
  `once` 的后续成功新内容仍按"模型已持有该 identity"被抑制——这正是 once 来源"同一会话固定快照"的契约（#2716）；
  这不违背"`Unavailable` 不算成功"：失败轮次从没提交过新值，slot 早在第一次成功发布时就已消耗。
- 可观测边界（现状未变）：`data.reason` 会进 REST 历史与 payload trace，但 `server/bridge.py` 的 socket 白名单
  只放 `contribution_name/order/action/revision/display`，所以实时事件里读不到 reason；两个通道的
  `message.content` 与投影结果一致，本次不做 wire 变更。

## 判定只来自历史

Projector 不再持有任何进程内状态：原来的 `_seen_by_session`（只用来区分 `initial` / `rehydrated` 文案）
和 `clear_session()` 已删除，`ChatOrchestrator.cleanup_session` 的对应调用一并去掉。

- `rehydrated` 由 `PriorContextState.history_identities` 判定，取自分支原始历史
  （`ContextBuilder.branch_entries()`，压缩前的 pre-fold 视图），因此进程重启、换 worker、
  另一个 loop 对同一 branch tip 得到完全相同的结论；`project()` 未显式传 `raw_entries` 时
  由 `prior_context_state` 通过该入口自行读取（builder 没有这个入口时退化为只看可见切片）。
- `session_id` 保留在 `project()` 调用契约里，但不再是记忆键；需要跨请求唯一性时，依据是分支历史。
- 冻结续跑（AskUser / parent continuation）用历史重建 `AssembledContext`，policy 取默认 `refresh`：
  这些值从不来自 loader，只可能是"已可见的同一 revision"，两种策略都是不写历史（reason 文案可能不同），
  因此不需要把 policy 持久化进历史条目，也避免了流式与历史 payload 多出一个不一致字段。

## 原因与可观测

- 模型可见：实际重新发布时，正文前缀加一行
  `Refresh reason: <短句>.\n`，短句由 `PUBLISHED_REASON_LINES` 从同一份 reason 表生成
  （首次注入 / 上一版不再适用 / 历史基线恢复 / 移除后再次提供）。移除标记正文保持原文。
- 机器可读：同一次决策写进历史条目 `data.reason`、projection trace（`context_projection_trace_as_dict`）
  和 assembly trace 的 `injection_policy`；`/debug` 决策面板与 payload 记录因此能直接回答
  "这条为什么又出现 / 为什么这次没出现"。
- 失败可诊断：load 失败时 `projection.errors` 带 `error_code`（`context-load-failed` /
  `context-load-timeout`），并且保留旧值的那次决策 reason 记为 `unavailable`，
  不再被写成 `unchanged`（那会安静地掩盖读取失败）。

## 时序与竞态

- loader 只在 logical loop 启动时执行一次（`PromptAssembler.assemble_contexts` 并行 gather）；
  工具轮次、LLM retry、steer、AskUser 作答、同一 loop 内的压缩恢复复用同一份 assembly。
  `ForcedCompactionContextRehydrator` 只用 assembly 重新投影，不会重新 load。
- 取消：`CancelledError` 从 `_load_one` 原样抛出，本轮不投影、不写历史；
  超时/异常降级为 `Unavailable`，同样不写历史、不清除上一个成功值。
- 顺序：`open_step` 以 branch tip 为父链依次 append，新条目用 `supersedes_entry_id` 指向被替代的可见条目；
  同一 session 的 loop 由 session 消息队列串行，因此同一分支不会有第二个并发写者。
  `supersedes_entry_id` 只能指向已经落库的条目（id 在持久化之后才分配），所以同一次投影内产生的两条条目之间没有取代链。
- 未覆盖（明确写出）：两个 logical loop 真并发装配同一 session 不在当前支持范围内（队列串行保证）。
  若将来允许并行，两者会各自发布一次相同 revision 的条目、后写者 supersede 先写者（内容相同、不丢信息）；
  届时若要严格唯一，应在 history writer 上做 compare-and-append，而不是在 Projector 里加回进程内集合。

## 非目标与未覆盖

- 不监听外部 Skill 文件 / KB 变化：新 revision 只可能被新的 logical loop 的 loader 发现，
  refresh 不等于"监听外部系统"。
- 回放不重放 Context 条目（现状不变）：`orchestrator/replay.py` 只复制 message / tool_* / mode_change /
  plan_status / ask_user_answer，回放期间不装配也不投影；回放切回自主模式后的第一次真实 chat 才重新投影，
  届时按所在分支的历史判定。
- 本 PR 没有任何内置 contribution 切到 `once`；#2716、#2717 各自在自己的 PR 里注册并给出端到端证据。

## 验证

`host/tests/test_context_injection_policy.py`（新增，13 个测试函数 / 15 个用例）：

| 验收 | 证据 |
|---|---|
| 1 可注册、可追踪、流式/历史同一投影 | 注册校验（未知 policy / 未知 update_format 报错）、assembly trace 带 `injection_policy`、`open_step` 的 `context:entry` 事件与分支历史经 `ProjectionBuilder` 得到同一 `TurnProjection`；仓库既有的 `tests/test_socketio_session_route_proxy.py::test_routed_context_raw_event_matches_history_projection`（真实事件产物 + SDK Vitest 校验）同样通过 |
| 2 once 状态机 | 首次成功才注入（失败不消耗）、同 identity 换内容被抑制（`once-consumed`）、`(kind,key)` 变化重新注入且不误撤回旧条目、移除后可再次注入（`restored`）、同一次投影里两个来源声明同一 identity 时只发布 order 在前的那一个 |
| 3 refresh 稳定结果与可读原因 | `refresh` 回归（`changed` / `rehydrated` / `removed`）+ 模型可见 `Refresh reason:` 行 + 历史 `data.reason` 逐条断言 |
| 4 loader 只在 loop 启动执行 | 计数 loader：一个 loop 一次；强制压缩恢复复用 assembly，仍然一次 |
| 5 并发/取消/超时/恢复/压缩 | 全新 projector（等价重启/另一 worker）得出同一结论、同实例跨分支重算 prior 不残留记忆、取消不写历史、失败保留（可见时 `unavailable`、折出后 `rehydrated` 且错误可诊断）、压缩后 `rehydrated` 恢复 |

跨分支唯一性的边界见上文"时序与竞态"：同一 session 的两个 logical loop 由会话队列串行，本次不引入
进程内集合；真并发场景与将来需要的 writer 侧 compare-and-append 已写明。

回归：`host/tests/test_context_projection.py`、`test_context_load_run.py`、`test_builtin_prompt_contexts.py`、
`test_agent_instructions_context.py`、`tests/test_orchestrator_chat.py`、`test_orchestrator_compaction*.py`、
`test_projection_context.py`、`test_replay_mode.py`、`test_plugin_mcp_prompt_projection.py`。

受影响的既有断言只改了会随本次契约变化的输出：模型可见正文多了 `Refresh reason:` 行、
assembly trace 多了 `injection_policy` 字段、冷 projector 的 `rehydrated` 判定（原来错标成 `initial`，
正是本次要修掉的进程内记忆依赖）。
