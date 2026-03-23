# 技术方案审查

## 1. 遗漏的 edge cases

### EC-1 [阻塞] 子智能体 `AskUserQuestion` 后的恢复路径未定义

- 设计在 [design.md:100](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/unified-swinging-ullman/docs/specs/260323-agent-interaction-refactor/design.md#L100) 和 [design.md:121](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/unified-swinging-ullman/docs/specs/260323-agent-interaction-refactor/design.md#L121) 定义了“子智能体可直接向用户提问”，但没有定义子智能体暂停后的恢复协议。
- 当前实现里 `fork_impl()` 是同步等待子智能体完成的单次调用，`engine.chat()` 只会恢复根会话，不会恢复某个已暂停的子智能体；用户后续回复会进入根会话而不是子智能体上下文。
- 如果不补这个状态机，子智能体第一次 `AskUserQuestion` 就会把“直接对话”退化成“父智能体收到一个未完成的工具结果”，需求 1 和需求 2 都无法成立。
- 建议补充：
  - 子智能体暂停态的持久化结构（agent_id、pending tool_call_id、loop_name、history pointer）。
  - 用户回复与具体子智能体的关联键。
  - `engine.chat()` 在 `waiting_for_input` 时优先恢复哪个 loop 的协议。

### EC-2 [高] 并发子智能体同时提问时没有仲裁规则

- 设计允许恢复 `AskUserQuestion`，也保留 `Agent` 并行执行，但没有定义多个子智能体同时进入等待输入时系统如何表现。
- 当前 TUI/Web 都只维护单个“等待提问”的前端状态，没有 per-loop 的 pending question 队列；后到的问题会覆盖先到的问题，用户回答也没有目标子智能体标识。
- 建议补充：
  - 同时只允许一个子智能体进入 `AskUserQuestion`，其余阻塞或失败。
  - 或者引入 per-agent pending question 列表和明确的回复路由。

### EC-3 [高] `require_tool_exit=True` 下纯文本回合会制造无界噪音

- 设计在 [design.md:104](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/unified-swinging-ullman/docs/specs/260323-agent-interaction-refactor/design.md#L104) 要求“LLM 返回无 tool_calls 时继续下一轮”，但没有定义连续纯文本输出、重复输出、空输出的处理。
- 当前 `agent_loop()` 每轮都会把 assistant 文本写入 history；如果模型持续输出“我将继续”之类的文本但不调用工具，会在达到 `max_turns` 前快速膨胀上下文，触发 compaction，并把无意义文本写进子智能体日志。
- 建议补充：
  - 连续 N 轮无工具调用时注入强制提醒或直接报错。
  - 空文本/重复文本去重。
  - `max_turns` 耗尽时返回明确错误态，而不是把 fallback summary 当作正常完成。

### EC-4 [中] `FinishTask` 与其他 pause 工具同轮出现时优先级不明确

- 设计只说明把 `FinishTask` 加入 `_PAUSE_TOOLS`，但没有定义以下场景：
  - 同一轮既调用 `AskUserQuestion` 又调用 `FinishTask`。
  - 一轮有多个 `FinishTask`。
  - `FinishTask` 之前还有普通工具调用失败。
- 当前 pause 语义依赖工具调用顺序扫描；如果不定义优先级，行为会取决于模型返回顺序，导致不可预测。
- 建议补充：
  - `FinishTask` 必须单独成轮，且同轮禁止其他 pause 工具。
  - 违反约束时返回结构化错误并要求模型重试。

### EC-5 [中] `FinishTask.summary` 的异常输入没有兜底

- 设计只给了 schema，没有定义空字符串、超长字符串、非结构化文本、敏感信息泄漏、JSON 解码失败时的处理。
- 当前工具结果最终会写入对话日志和上游工具结果文件；如果 summary 极长或格式失控，会污染会话历史与后续 fork 上下文。
- 建议补充长度限制、最小字段校验和失败回退策略。

### EC-6 [中] 进程重启/rewind 后的等待输入态未覆盖

- 设计没有说明“子智能体已提问但用户尚未回答”时，服务重启、会话恢复、rewind 会怎样处理。
- 当前 `ConversationLog` 只对根会话有稳定恢复流程，子智能体暂停态没有单独持久化契约。
- 建议把暂停中的子智能体状态纳入 session 恢复模型，而不是只依赖内存中的调用栈。

## 2. 架构设计问题

### AD-1 [阻塞] 方案没有定义子智能体 pause/resume 协议，导致核心需求不可实现

- 这是当前方案最大的架构缺口。
- 设计把“子智能体提问”和“子智能体结束”都试图塞进现有 `agent_loop()` 的 `pause_tool` 机制里，但 `fork_impl()` 目前是同步函数式封装，不具备可恢复 continuation。
- 如果不引入显式的子智能体运行态模型，`AskUserQuestion` 和 `FinishTask` 只能二选一：要么子智能体永远不能真正等待用户，要么 `Agent` 工具永远不能在单次根回合内结束。
- 建议先定清楚以下架构：
  - `Agent` 是否从“同步工具调用”升级为“可暂停的子流程”。
  - 子智能体状态存储位置与生命周期。
  - 根智能体、子智能体、前端三者之间的事件编排。

### AD-2 [高] 把 `FinishTask` 建模为 `pause_tool` 是语义混淆

- 设计在 [design.md:83](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/unified-swinging-ullman/docs/specs/260323-agent-interaction-refactor/design.md#L83) 把 `FinishTask` 放进 `_PAUSE_TOOLS`。
- 但 `FinishTask` 不是“暂停等待外部输入”，而是“终态提交并退出”。把终态和暂停态复用同一信号，会把状态机复杂度泄露到 `engine.chat()`、TUI/Web `chat:end`、历史恢复、测试断言里。
- 更合理的建模是：
  - `AskUserQuestion` 走 pause/resume 通道。
  - `FinishTask` 走 completed/result 通道。
  - 父智能体只接收一个结构化 child result，而不是依赖 `pause_tool == "FinishTask"` 做特殊分支。

### AD-3 [高] 删除 TaskManager 后没有给执行态 UI 提供替代的进度模型

- 设计在 [design.md:151](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/unified-swinging-ullman/docs/specs/260323-agent-interaction-refactor/design.md#L151) 直接删除 `TaskTracker`、task tools、task route、task events。
- 但当前 Web 端仍用 task store 作为执行进度骨架，`TaskPanel`、`ship-attack` 的 step sync、`session-store` 初始化都会读取 `/api/sessions/{id}/tasks` 和 `task:*` 事件。
- 方案没有说明替代数据源是什么：
  - 由 `PLAN.yaml` 直接驱动执行进度？
  - 由 loop/agent 事件推导进度？
  - 还是整个执行态任务面板一起下线？
- 在替代模型未定义前，直接删除 TaskManager 会把“计划转执行”的信息链切断。

### AD-4 [中] 设计把“仅改后端，前端后续调整”当作阶段切分，但事件契约已经是跨端耦合

- [design.md:5](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/unified-swinging-ullman/docs/specs/260323-agent-interaction-refactor/design.md#L5) 明确说“全部在 Python 后端完成，前端后续调整”。
- 这和当前项目约定冲突：流式事件与历史加载必须渲染一致；一旦你改了 pause tool、task events、SearchSkills 结果或 session 初始化接口，前端必须同步更新，否则不是“功能暂未接线”，而是“现有路径直接坏掉”。
- 该方案需要把 Web/TUI 的事件消费与历史解析一起纳入同一设计，而不是留到后续。

### AD-5 [中] 技能系统“去类型化”后缺少新的调度启发式

- 设计在 [design.md:137](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/unified-swinging-ullman/docs/specs/260323-agent-interaction-refactor/design.md#L137) 删除了 `SkillType` 和 `context`，但没有补一个新的“何时 fork / 何时 inline”的稳定依据。
- 仅靠主提示词让模型“自主判断”，会使技能调度策略退化为纯 prompt 行为，难以测试，也难以稳定复现。
- 建议至少保留一种非 UI 暴露的内部启发式，或者定义可观测的调度规则用于测试。

## 3. 潜在兼容性风险

### CR-1 [阻塞] 当前 Web 前端会因 `/api/sessions/{id}/tasks` 删除而直接报错

- `web/packages/core/src/api/sessions.ts` 仍会请求 `getSessionTasks()`。
- `web/packages/core/src/stores/session-store.ts` 在切换会话时无条件调用该接口。
- `web/packages/core/src/api/socket.ts` 仍订阅 `task:updated`、`task:synced`。
- 设计文件只列了 server route 删除，没有把这些前端调用点纳入改造范围。

### CR-2 [高] 当前执行态 UI 会因为 task store 失去数据源而退化

- `web/apps/web/src/components/task/TaskPanel.tsx` 和 `web/apps/web/src/components/ship-attack/hooks/use-step-sync.ts` 都以 task store 作为主要状态来源。
- 即便后端不再报错、只是返回空数组，执行进度面板和基于任务的步骤同步也会静默失效。
- 如果产品上仍需要“执行中有哪些步骤、当前做到哪一步”的可视化，这属于功能回退，不是内部重构。

### CR-3 [高] `HookContext.task_tracker` 删除会破坏现有 hook ABI

- 设计在 [design.md:157](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/unified-swinging-ullman/docs/specs/260323-agent-interaction-refactor/design.md#L157) 和 [design.md:171](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/unified-swinging-ullman/docs/specs/260323-agent-interaction-refactor/design.md#L171) 删除 `task_tracker`。
- Hook 是项目级/用户级可插拔扩展，不只是内部实现；删除字段会让依赖该字段的本地 hook 在运行时直接崩溃。
- 如果确实要删，至少应在一个过渡版本里保留字段但标记废弃，或给出兼容层。

### CR-4 [高] 现有 TUI 与测试基线会因 `task:*` 事件移除而失效

- TUI 仍处理 `task:updated` 显示。
- `tests/test_tui_loop_event_routing.py`、`tests/test_tasks.py`、`tests/test_sync_plan.py` 明确依赖 `TaskTracker`、task tools 和 `task:*` 事件。
- 设计的“重点关注这些测试，可能需要更新断言”低估了影响范围；这不是少量断言调整，而是执行态模型被整体替换。

### CR-5 [中] `SearchSkills` 返回格式变化会影响现有技能消费方

- 设计在 [design.md:147](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/unified-swinging-ullman/docs/specs/260323-agent-interaction-refactor/design.md#L147) 删除 `type/context`。
- 当前主提示词、内置 skill 文档以及潜在外部自动化都可能基于这些字段做调度或展示。
- 如果不同时更新：
  - builtin skill 文档中的示例输出；
  - prompt 中关于技能选择的说明；
  - 任何直接解析 `SearchSkills` JSON 的前端/脚本；
  会出现“类型字段静默消失”的兼容问题。

### CR-6 [中] 会话历史与流式事件的一致性风险未被设计覆盖

- 当前项目要求“WebSocket 流式输出与 REST 历史加载必须产生相同渲染结果”。
- 该方案同时改了：
  - 子智能体的 pause/finish 语义；
  - `SearchSkills` 返回结构；
  - `task:*` 事件与任务 REST 初始化路径；
  - 可能新增 `FinishTask` 的工具结果展示。
- 但测试策略只写了“运行现有 pytest + 手动 TUI 测试”，没有定义历史加载与流式两条路径的对齐测试。
- 这会让实现非常容易出现“流式能用，刷新页面后历史渲染错乱”的回归。
