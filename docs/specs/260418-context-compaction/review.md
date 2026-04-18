# 上下文压缩设计硬审

审查范围：
- `docs/specs/260418-context-compaction/requirements.md`
- `docs/specs/260418-context-compaction/design.md`
- `CLAUDE.md`
- 现有实现：
  - `core/src/blade_agent/core/protocols/llm.py`
  - `core/src/blade_agent/core/protocols/history.py`
  - `host/src/blade_agent/host/sessions/context.py`
  - `host/src/blade_agent/host/sessions/history.py`
  - `host/src/blade_agent/host/orchestrator/chat.py`
  - `host/src/blade_agent/host/llm/client.py`

## 1. 需求覆盖

结论：❌ 存在设计缺陷。`design.md` 覆盖了大部分主路径，但没有完整覆盖 10 个需求和 12 条决策，且有几处与需求正文直接冲突。

证据：
- 需求 1.2 要求“`context_length_exceeded` 后立即强制压缩并自动重试”，但设计只定义了“入口检查 + 出口检查”两种时机，没有定义错误分支的强制压缩重试路径。见 `requirements.md:40-43`、`design.md:66-69`、`design.md:503-510`。
- 需求 1.4 要求“修改配置后下一次判断使用新值”，但设计把 `CompactionConfig` 作为常规注入配置，没有说明运行期如何刷新。见 `requirements.md:43`、`design.md:108-126`、`design.md:451-465`。
- 需求 3.1 明确写了“默认保留 `keep_recent_tokens = 20000` token 的消息”，设计改成 `context_window * (1 - ratio)`，两者不是一回事。以默认 `0.75` 和 `128k` 窗口计算，设计实际保留的是 `32k`。见 `requirements.md:62-63`、`design.md:123-125`、`design.md:174-195`。
- 需求 3.5 明确要求 split-turn，“在 assistant 消息处切分”，设计在 `cut_point.py` 中显式写了“本次迭代不做 split-turn”。这是正面冲突。见 `requirements.md:66`、`design.md:191-195`。
- 需求 5.1 要求 `compaction:start` 包含“预计耗时”，需求 5.3 要求 `compaction:end` 包含“节省比例”。设计事件 payload 没有这两个字段。见 `requirements.md:85-89`、`design.md:405-415`。
- 需求 6.5 要求“连续 3 次压缩失败后降级 fallback”。设计把“三次失败”实现成 `Summarizer` 单次压缩内部的三次 LLM 调用失败，而不是跨多次压缩尝试的失败计数。见 `requirements.md:102`、`design.md:252-253`、`design.md:505-506`。
- 需求 9.2 要求 `COMPACTION_RATIO=0` 时手动 `/compact` 返回“压缩已禁用”，设计只在 `should_compact()` 里禁用自动判断，没有定义手动入口的禁用反馈。见 `requirements.md:132-135`、`design.md:163-172`、`design.md:391-399`。
- 决策 D-10 说“原始消息打 `archived` 标记而非物理删除”，设计只有“追加 compaction 条目 + ContextBuilder 过滤”，没有任何 archived 标记方案。见 `requirements.md:26-27`、`design.md:13-14`、`design.md:339-345`。

建议修复：
- 在设计里单列“错误触发路径”，补上 `context_length_exceeded -> forced compaction -> retry once` 的时序和幂等约束。
- 明确 `COMPACTION_RATIO` 的读取时机。若不支持热更新，就把需求 1.4 改掉；若支持热更新，就说明从哪一层按次读取。
- 统一需求 3.1 与需求 9.3 / D-12 的口径。当前 `20k` 默认值与“单一 ratio 推导目标预算”不能同时成立。
- 要么实现 split-turn，要么回改需求 3.5；二者不能同时保留。
- 补齐事件 payload 字段，并把“连续 3 次失败”的计数范围定义为“跨压缩尝试”还是“单次压缩内部重试”。
- 为 D-10 补出 archived 标记的载体；如果最终不做 archived 标记，就应同步修订需求和决策。

## 2. 架构契合度

结论：❌ 存在设计缺陷。设计一边强调“loop 不侵入”，一边又要求给 `AgentLoopResult` 新增 `last_usage`；这已经是对 core runtime 类型边界的侵入，而且现有 host 层已经有更干净的拿法。

证据：
- 设计把“入口/出口检查都放在 `ChatOrchestrator`”作为 D-01 的核心原则，同时在出口方案里要求 `AgentLoopResult.last_usage`。见 `design.md:11-14`、`design.md:373-390`。
- 现有 LLM client 已经把 usage 放回 assistant message 的 `_usage` 字段。见 `host/src/blade_agent/host/llm/client.py:369-370`。
- `agent_loop()` 已经把 raw assistant message 传给 `on_entry`，而 `_persist_runtime_entry()` 会原样持久化到 history，不会剥离 `_usage`。见 `core/src/blade_agent/core/runtime/loop.py:561-582`、`host/src/blade_agent/host/orchestrator/chat.py:158-178`、`host/src/blade_agent/host/sessions/history.py:305-309`。
- 历史投影路径已经直接从历史 message 读取 `_usage`。见 `host/src/blade_agent/host/projections/builder.py:518-530`。
- `AgentLoopResult` 目前是非常瘦的 runtime 返回值，只含 `output/turns_used/pause_tool/finish_reason`。见 `core/src/blade_agent/core/runtime/types.py:67-74`。

建议修复：
- 不要修改 `AgentLoopResult`。在 host 层增加一个辅助函数，从 `history_store.entries(branch_tip=current_branch_tip_ref[0])` 逆序寻找最近一条 assistant message，并读取其 `_usage.prompt_tokens`。
- 若担心扫描历史的成本，可在 `_record_interaction_message()` 中缓存最近一次 assistant `_usage` 到局部变量或 `current_branch_tip_ref` 旁边的轻量状态，而不是改 core 类型。
- 这样能保持 `core` 继续只负责“纯 loop 结果”，usage 作为 host 层观测数据处理，边界更干净。

## 3. rewind / 分支正确性（D-11）

结论：❌ 存在设计缺陷。设计对“JsonlHistoryStore 原生保证 rewind 不带出压缩条目”的判断只对一部分 rewind 路径成立，对 `checkout(position="turn_end")` 并不成立。

证据：
- 设计的论断是“rewind 到压缩之前的节点开新分支，本就不会返回之后的 compaction”。见 `design.md:345-346`。
- 现有 `entries(branch_tip=...)` 的确是按 parent 链回溯，所以如果 `branch_tip` 真停在 compaction 之前，后续 compaction 不会出现。见 `host/src/blade_agent/host/sessions/history.py:140-153`。
- 但 `checkout()` 的 `position="turn_end"` 并不是“该 turn 结束位置”，而是 `_deepest_descendant(checkpoint_id)`。见 `host/src/blade_agent/host/sessions/history.py:198-208`。
- `_deepest_descendant()` 会沿着“最后一个 child”一路走到最深后代，不区分“同一 turn”与“后续 turn”，也不区分“当前想回到 compaction 之前”与“某个后续分支已经发生过 compaction”。见 `host/src/blade_agent/host/sessions/history.py:410-421`。

建议修复：
- 在设计里把 D-11 的前提说清楚：当前“原生保证”只对 `branch_tip` 已经明确落在 compaction 之前的情况成立。
- 若产品层真的暴露 `turn_end` rewind，就必须先修复 `checkout(turn_end)` 语义，改为“该 checkpoint 所属 turn 的尾节点”，不能用“最深后代”偷换。
- 至少补两组测试：`before` 路径、`turn_end` 路径，分别验证 compaction 前后 rewind 的行为。

## 4. ContextBuilder 折叠逻辑

结论：❌ 存在设计缺陷。设计里“找到最新 compaction，然后从该索引开始收集”的写法，没有处理好它与现有 planning 折叠状态机的组合，尤其是 compaction 发生在 planning 模式进行中时。

证据：
- 当前 `ContextBuilder.build_llm_context()` 先扫全量历史，识别“某个 planning enter 是否已经由 planning_summary 压缩”，再在第二遍用 `in_compressed` 过滤 planning 段里的普通 message。见 `host/src/blade_agent/host/sessions/context.py:29-70`。
- 现有测试已经覆盖了两种 planning 边界顺序：summary 在 exit 之后，以及 summary 在 exit 之前。见 `tests/test_host_history.py:153-238`。
- 设计新增逻辑是“找到最新 compaction 条目索引，输出时从该索引开始收集”。见 `design.md:341-345`。
- 如果 `planning_enter` 发生在 compaction 之前，而 `planning_summary / planning_exit` 发生在 compaction 之后，那么从 compaction 索引截断后，后续遍历将看不到原始 `planning_enter`，`in_compressed` 状态就无法正确建立，最终会把本应被 planning_summary 折叠的 message 直接漏放进 LLM 上下文，或者出现 `compaction + planning_summary` 双摘要并存。
- 设计没有定义“planning 折叠”和“compaction 折叠”的组合顺序，也没有说明 compaction 是否允许在 planning mode 进行中触发。见 `design.md:339-345`、`design.md:351-387`。

建议修复：
- 不要在原始 entry 流上直接“先截断再做 planning 折叠”。更稳妥的方案是：
  - 先基于全量 entry 计算 planning 折叠结果。
  - 再在折叠后的消息流上应用“最新 compaction 覆盖之前内容”的规则。
- 或者更简单，明确规定“planning mode 活跃时禁止自动 compaction”，把复杂组合暂时排除。
- 无论采用哪条路，都要新增测试：
  - compaction 发生在 planning 进行中；
  - compaction 发生在 planning_summary 之前；
  - 一个会话同时存在 `planning_summary` 和多次 `compaction`。

## 5. 归档事务性

结论：⚠️ 有改进建议。`summarize` 成功但 `append` 失败这一条路径基本是安全的，但 rollback 契约写得还不够完整，尤其没有把临时目录清理责任说透。

证据：
- 设计流程是 `archive.write -> summarize -> history.append(compaction)`；`append` 抛错会进入 except 并调用 `archiver.rollback(compaction_id)`。见 `design.md:286-335`。
- 这意味着“summary 成功但 append 失败”时，历史尚未追加 compaction 条目，理论上只要 rollback 删除归档目录，就不会把归档残留在可见状态。
- 但 `rollback()` 的契约只写了“删除本次 compaction 目录”，而 `write()` 的契约写的是“先写临时目录，全部成功后 rename；失败则清理”。见 `design.md:203-210`。
- 也就是说，最终目录的清理有定义，临时目录的命名、生命周期、幂等清理责任没有被设计文档明确固化；这会给实现留下歧义。

建议修复：
- 保留现有顺序，不要把 `append(compaction)` 提前。
- 把 `Archiver.write()` 的事务边界写完整：临时目录放在哪里、命名规则是什么、失败时谁负责清、`rollback()` 是否需要同时清 final dir 和 temp dir。
- 最好让 `write()` 返回一个“事务句柄”或“已落盘路径集合”，而不是只靠 `compaction_id` 反推，以便 append 失败、取消、磁盘异常时做幂等清理。
- 补测试覆盖：
  - summarize 成功、append 失败；
  - write 中途失败；
  - cancel 发生在 write 与 summarize 之间。

## 6. 并发锁粒度

结论：❌ 存在设计缺陷。设计里的 session-level `asyncio.Lock` 太粗，而且和现有 `_running_tasks` 机制重叠；若处理不当，还会把“自动压缩发生在 `_run_chat` 内部”这个事实变成非重入死锁点。

证据：
- 当前 `ChatOrchestrator.chat()` 已经保证“同一 session 只能有一个 chat task 运行”，重复进入会直接报错。见 `host/src/blade_agent/host/orchestrator/chat.py:376-395`。
- 设计又提出“`_run_chat` 和 `run_manual_compaction` 共用 `Dict[session_id, asyncio.Lock]`”。见 `design.md:399-402`。
- 同一份设计里又要求在 `_run_chat` 内部做入口压缩和出口压缩。见 `design.md:351-387`。
- `asyncio.Lock` 不是可重入锁。如果实现成“`_run_chat` 先拿 session lock，再在入口/出口调用 compactor 时再次走同一加锁路径”，就会死锁；如果只让 manual 路径拿锁，那这把锁对 auto path 基本没有新增价值。

建议修复：
- 不要再引入一把覆盖整个 session 生命周期的通用 lock。
- 保留现有 `_running_tasks` 作为“chat 互斥”的唯一机制。
- 额外维护一个轻量的“manual compaction admission”状态即可，例如：
  - 若 `_running_tasks[session_id]` 正在执行，手动压缩直接 409；
  - 自动压缩只在 `_run_chat` 内同步执行，不再走外层互斥；
  - 如需支持“纯手动 compaction task”，为它单独维护 `_compaction_tasks`，不要和 chat 共用同一把非重入锁。
- 还需要定义 `stop(session_id)` 对“出口自动压缩”和“纯手动压缩”的取消语义，否则 ESC/UI Stop 只能取消 chat，不能取消独立 compaction。

## 7. token 估算准确性

结论：⚠️ 有改进建议。`len(text) // 4` 对普通自然语言还能勉强用，但对大量 JSON 工具调用、tool arguments、结构化 content 的低估风险明显偏大。

证据：
- 设计把未发送内容的估算定义为“pi-mono 风格 `len(text) // 4`”，并说“role、tool_call_id 等字段也计入”。见 `design.md:152-172`。
- 现有 LLM client 对真正发给模型的 assistant/tool 消息会保留 `tool_calls.function.arguments`、文本块、以及经过 `prepare_history()` 的结构。见 `host/src/blade_agent/host/llm/client.py:80-124`。
- JSON 参数、短 key、标点、转义字符串在很多 tokenizer 下并不会接近“4 个字符 1 token”；纯英文 JSON 甚至可能更接近“1~2 个字符 1 token”。
- 现有代码已经能拿到精确的 `_usage.prompt_tokens`。见 `host/src/blade_agent/host/llm/client.py:369-370`、`core/src/blade_agent/core/runtime/loop.py:581-582`。

建议修复：
- 估算不要重新扫整段历史。优先策略应改成“最后一次精确 `prompt_tokens` + 本轮新增消息的增量估算”。
- 增量估算至少要基于“发给模型前的 prepared message 序列化结果”，而不是只看 `content` 文本。
- 对 `assistant.tool_calls[].function.arguments`、`tool` 消息 JSON、列表型 content 单独加权，避免系统性低估。
- 如果第一版仍坚持 `len/4`，建议加一个保守系数，至少在工具调用密集场景下别把阈值判断做得过于乐观。

## 8. 压缩条目的 kind / role

结论：❌ 存在设计缺陷。把 compaction 的 `message.role` 设为 `system` 不合适，会与已有 system prompt 并列进入 LLM 历史，语义上过强，而且与项目现有“摘要类上下文用 user role 注入”的做法不一致。

证据：
- 设计伪代码把 compaction entry 写成：
  - `kind: "compaction"`
  - `message.role: "system"`
  - `message.content: summary`
  见 `design.md:303-319`。
- `agent_loop()` 每次都会先插入一条真正的 system prompt，然后再把 history 追加进去。见 `core/src/blade_agent/core/runtime/loop.py:459-460`。
- 现有 planning 压缩摘要不是 system，而是 `role="user"` 的 `<planning-summary>`。见 `host/src/blade_agent/host/_engine_helpers.py:412-420`。
- 仓库里几乎没有“把历史消息持久化成第二条 system message 再喂回主 chat loop”的先例。与之相反，system role 主要用于一次性 prompt 构建或内部子任务。见 `core/src/blade_agent/core/runtime/loop.py:459`、`host/src/blade_agent/host/orchestrator/plan_progress.py:343`。

建议修复：
- compaction summary 不要用 `system`。更安全的选择是：
  - `role="user"`，外包裹 `<compaction-summary>` 标签；
  - 或者保留 `kind="compaction"`，在 PromptBuilder 里把它渲染成专门的“历史摘要块”，而不是普通 chat message。
- 如果担心用户可见层把它当成用户消息展示，就在 `ProjectionBuilder` 层决定显示样式，不要靠 system role 来“藏”。
- 同时补一条约束：system prompt 仍然只能有一条，compaction summary 只是历史事实，不是新的行为准则。

## 9. 配置语义

结论：⚠️ 有改进建议。`COMPACTION_RATIO` 同时控制“何时触发”和“压到多低”在数学上自洽，但操作语义不清晰，高 ratio 会导致过度压缩，而且它与需求 3.1 的 `keep_recent_tokens=20000` 默认值互相打架。

证据：
- 决策 D-12 和设计实现都把目标保留预算定义为 `context_window * (1 - ratio)`。见 `requirements.md:28`、`design.md:123-125`。
- 这意味着 `ratio=0.9` 时，在 `128k` 窗口下目标只剩 `12.8k`；用户把 ratio 调大，本意通常是“更晚触发”，但这里同时也变成“触发后压得更狠”。
- 需求 3.1 又单独写了“默认保留 20000 token”，和 `1 - ratio` 推导式不能同时成立。见 `requirements.md:62-63`。

建议修复：
- 如果坚持单一 env 变量，至少给目标预算加下限，例如 `max(20000, context_window * (1 - ratio))`。
- 更清晰的命名是把这个配置显式叫做 `COMPACTION_TRIGGER_RATIO`，压缩目标则在设计内部固定一个保守策略，不再反向绑定到同一参数。
- 无论是否拆参数，都要在文档里明确说明“ratio 越大，触发越晚，但单次压缩越激进”，否则运维和高级用户会误判。

## 10. 测试策略完备性

结论：❌ 存在设计缺陷。当前测试清单是一个不错的起点，但没有覆盖这份设计里最容易出错的边界：rewind 组合、planning 组合、并发、abort、失败计数与 forced retry。

证据：
- 设计列出的测试主要是模块级 happy path 和少量集成测试。见 `design.md:468-497`。
- 结合现有实现，至少还缺这些关键用例：
  - `context_length_exceeded -> forced compaction -> auto retry`。
  - `COMPACTION_RATIO=0` 时自动不触发、手动 `/compact` 返回禁用提示。
  - rewind 的 `before` 与 `turn_end` 两条路径分别覆盖 compaction 前/后。
  - compaction 发生在 planning mode 活跃期间，以及 `planning_summary` 先于 `planning_exit` 的场景。
  - `summarize` 成功但 `append` 失败，确认 archive final dir 与 temp dir 均被清理。
  - abort 发生在 archive 写入阶段、summary 阶段、出口自动压缩阶段。
  - “连续 3 次压缩失败”到底是跨运行计数还是单次运行内重试，必须有状态化测试。
  - 若采用 host-only usage 读取方案，需要测试最近 assistant `_usage.prompt_tokens` 的提取逻辑，而不是改 core。
  - 流式通道事件名与历史重建路径的一致性。当前代码里已有 `system:compaction:start/end` 的旧投影分支，但没有对应 emit 端；新设计又改成 `compaction:*`，若不加测试，极易出现双轨失配。见 `host/src/blade_agent/host/projections/builder.py:170-195`。

建议修复：
- 在测试计划里补上上述用例，尤其是：
  - `tests/test_compaction_rewind.py` 细分为 `before` / `turn_end` / 分支后再次压缩；
  - `tests/test_context_builder_compaction.py` 专门验证 planning + compaction 组合；
  - `tests/test_compaction_abort.py` 覆盖不同阶段取消；
  - `tests/test_compaction_retry.py` 覆盖 `context_length_exceeded` 和“三次失败 fallback”。
- 只要这些关键测试还没进计划，我不建议进入实现拆分。

## 总体判断

结论：**不建议直接进入任务拆分阶段，应该先修改设计。**

理由：
- 当前设计不是“小缺口”，而是有几处会直接影响实现正确性的核心问题：
  - `AgentLoopResult.last_usage` 不必要地侵入 core 边界；
  - D-11 对 rewind 原生保证的判断过度乐观，遗漏 `turn_end`；
  - ContextBuilder 的 compaction 折叠与 planning 折叠存在组合漏洞；
  - session-level lock 方案与现有 `_running_tasks` 机制重叠，并存在非重入死锁风险；
  - compaction summary 采用 `system` role 会污染主对话的 system 层级。
- 在这些点收敛之前，后续任务拆分很容易把问题固化进实现和测试，返工成本会更高。

建议的前置修订顺序：
- 先改设计里的 2、3、4、6、8、9 节核心方案。
- 再回填需求覆盖缺口，特别是 `context_length_exceeded`、split-turn、失败计数、COMPACTION_RATIO=0 手动语义。
- 最后重写测试计划，确认关键边界都被点名后，再进入 `tasks.md`。
