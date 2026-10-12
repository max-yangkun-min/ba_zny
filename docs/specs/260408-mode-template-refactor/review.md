> 会话模板机制及旧字段已退出；本文相关描述仅为历史设计，当前身份与升级方案见 [退出设计](../261012-remove-session-template-fields/design.md)。

# 设计审查

## Critical — `template_id` 迁移方案不完整，旧 session 会直接失效

- 需求要求把 `entry_type` 全链路替换为 `template_id`，并完成 SQLite 列迁移（[requirements.md](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/docs/specs/260408-mode-template-refactor/requirements.md#L62)）。
- 设计在 chat 链路里直接按 `TemplateId(session_info.template_id)` 读取模板（[design.md](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/docs/specs/260408-mode-template-refactor/design.md#L230)），但向后兼容章节只覆盖了历史事件格式，没有说明旧 SQLite 行如何从 `entry_type` 回填到 `template_id`（[design.md](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/docs/specs/260408-mode-template-refactor/design.md#L396)）。
- 当前实现里 `SessionIndex` 的存储、查询、过滤仍全部基于 `entry_type`（[index.py](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/host/src/blade_agent/host/sessions/index.py#L26)），旧值集合也仍定义在 [entry_types.py](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/host/src/blade_agent/host/sessions/entry_types.py#L7)。

建议：
- 设计里补充双阶段迁移：先 `ADD COLUMN template_id`，按 `entry_type -> TemplateId` 回填，再切换读路径，最后再删旧列。
- 所有读取路径在过渡期使用 `template_id if not null else legacy_entry_type_mapping(entry_type) else default`，避免旧 session 在 chat/list/get 时抛错。
- 明确 `entry_type_prefix` 到 `template_id` 的筛选迁移方案，否则 SkillsPage 的旧数据查询会断。

## Major — SessionTemplate 缺少模板级工具能力定义，`extract_history` 会在“功能缺失”和“权限外溢”之间二选一

- 需求要求 `skill_editor_extract_history` 模板预装 skill-writing 相关技能，并且能完成历史会话提炼（[requirements.md](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/docs/specs/260408-mode-template-refactor/requirements.md#L25)）。
- 当前实现依赖 `chat.py` 里的 `is_skill_editor_entry_type` 特判，只有 skill editor 才能看到 `ListSessions` / `GetSessionHistory`（[chat.py](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/host/src/blade_agent/host/orchestrator/chat.py#L171)），而 skill editor 提示词明确要求调用这两个工具（[prompt.py](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/host/src/blade_agent/host/orchestrator/prompt.py#L145)）。
- 设计删除这条特判（[design.md](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/docs/specs/260408-mode-template-refactor/design.md#L328)），但 `SessionTemplate` 只有 `skill_ids/prompt/init_session`，没有模板级 tool filter / extra tools（[design.md](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/docs/specs/260408-mode-template-refactor/design.md#L33)）；同时 4 个 skill editor 模板都没有填 `skill_ids`（[design.md](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/docs/specs/260408-mode-template-refactor/design.md#L104)）。

建议：
- 给 `SessionTemplate` 增加模板级工具能力定义，例如 `tool_filter_delta` / `extra_allowed_tools`，由 `template + mode` 共同决定最终 `scoped_registry`。
- 在设计里显式填出 `SKILL_EDITOR_EXTRACT_HISTORY` 的 `skill_ids`，满足需求里“预装 skill-writing 相关技能”的验收标准。
- 为“普通模板不可见 `ListSessions/GetSessionHistory`、extract_history 模板可见”补一条集成测试。

## Major — `default_mode` 只是声明，没有任何落地路径，新增非 executing 默认模式会失效

- 设计把 `default_mode` 作为 `SessionTemplate` 的一等字段（[design.md](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/docs/specs/260408-mode-template-refactor/design.md#L41)），并在“数据分析师”示例里声明 `default_mode=ModeId.RESEARCH`，同时声称“不需要修改 orchestrator、prompt builder、engine 的任何逻辑”（[design.md](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/docs/specs/260408-mode-template-refactor/design.md#L446)）。
- 但设计里的 `ModeManager.get_mode()` 仍默认从 `EXECUTING` 开始推导，只看历史中的 `mode_change`（[design.md](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/docs/specs/260408-mode-template-refactor/design.md#L213)）；`create_session()` 也没有写入初始 mode 信息（[design.md](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/docs/specs/260408-mode-template-refactor/design.md#L139)）。

建议：
- 明确初始 mode 的落地方式：创建 session 时写入一条初始 `mode_change`，或在 `session_header` 中持久化 `default_mode/template_id`，并让 `get_mode()` 在无历史切换时回退到 header/template。
- 为“新 template 默认进入 research/planning”补单测和 E2E，避免设计示例成为伪能力。

## Major — 删除 `allowed_tools` 后，fork/子 agent 的工具继承存在逃逸风险

- 设计要删掉 `agent_loop` 的 `allowed_tools` 二次检查，把安全边界完全压到 `scoped_registry`（[design.md](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/docs/specs/260408-mode-template-refactor/design.md#L230)）。
- 当前 `ForkToolProvider` 生成子 agent registry 时，读取的是 provider 绑定的 registry，而不是“当前这轮 chat 已经裁剪过的 scoped_registry”（[fork.py](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/host/src/blade_agent/host/tool_host/fork.py#L114)）；而这个 provider 在 Engine 初始化时绑定的是全量 registry（[engine.py](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/host/src/blade_agent/host/engine.py#L787)）。
- 当前 `agent_loop` 仍保留 `allowed_tools` 兜底（[loop.py](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/core/src/blade_agent/core/runtime/loop.py#L305)）。这个兜底一旦删除，如果未来某个受限 mode 仍允许 `Agent`，子 agent 会回到全量工具集。

建议：
- 在设计里明确 fork 的继承规则：子 agent 必须从父级 `scoped_registry` 再裁一层，而不是从 engine 级全局 registry 重建。
- 最直接的做法是让 `ForkRequest` 持有父级已裁剪 registry，或在 `subset()` 时为 fork provider 重新绑定当前子集。
- 为“受限 mode 允许 Agent，但子 agent 仍不能越权调用额外工具”补回归测试。

## Major — `mode_change` 的规划边界迁移只覆盖了 `get_mode()`，没有覆盖现有的压缩与解析消费者

- 当前规划段压缩完全依赖 `planning_enter/planning_exit` 边界扫描（[context.py](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/host/src/blade_agent/host/sessions/context.py#L27)）。
- 设计只在兼容性章节里一句话提到“`build_llm_context` 也要兼容两种格式”（[design.md](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/docs/specs/260408-mode-template-refactor/design.md#L414)），但没有说明 mixed history、`planning -> research`、以及旧/新事件混排时如何识别规划段。

建议：
- 单独设计“规划边界识别”帮助函数，明确进入规划看 `to == planning`，退出规划看 `from == planning`，并兼容旧 `planning_enter/exit`。
- 把 compaction 的测试矩阵写全：旧格式、新格式、混合格式、多轮 planning、`planning -> 非 executing`。
- 不要只在 `ModeManager.get_mode()` 里兼容旧格式，`ContextBuilder`、计划提取、历史投影都要复用同一套边界识别逻辑。

## Major — 前端规划可视化受影响范围被低估，当前文件清单不够

- 设计目前只列了 `projection.ts`、`session.ts`、`api/sessions.ts`、`api/socket.ts`、`session-store.ts`、`SkillsPage.tsx`（[design.md](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/docs/specs/260408-mode-template-refactor/design.md#L339)）。
- 但当前前端里真正依赖 `planning_enter/planning_exit` 的还有：
  - `parsePlanMessages()`（[parse-plan-messages.ts](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/web/packages/core/src/components/plan/parse-plan-messages.ts#L24)）
  - `extractLatestPlanMessages()`（[extract-plan-messages.ts](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/web/packages/core/src/components/plan/extract-plan-messages.ts#L3)）
  - `chat-store` 的 `projectionToMessage()` / `applyPlanningSideEffects()`（[chat-store.ts](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/web/packages/core/src/stores/chat-store.ts#L75)）
  - `MessageList` 的规划分隔线与 PlanSummaryCard 触发逻辑（[MessageList.tsx](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/web/packages/core/src/components/chat/MessageList.tsx#L18)）
  - 历史加载时的 mode 推导（[session-store.ts](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/web/packages/core/src/stores/session-store.ts#L155)）以及流式更新时的 mode 推导（[socket.ts](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/web/packages/core/src/api/socket.ts#L195)）。

建议：
- 设计文档把“规划边界消费者”单列成一组修改项，不要只列 transport/schema 层。
- 明确 `mode_change` 在前端 message 层的表现形式：是保留 `kind="planning_enter/planning_exit"` 的派生兼容层，还是全面改成 `kind="mode_change"` 并让所有组件按 `content.from/to` 解析。
- 按项目约定补一条“流式事件序列”和“REST 历史回放”渲染一致性的回归测试。

## Minor — Prompt 简化方案没有交代 `cacheable/transient` 语义是否被有意放弃

- 设计把 `mode.prompt` 直接并入 system prompt，并删除 `stable_prefix_length` / `layers`（[design.md](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/docs/specs/260408-mode-template-refactor/design.md#L276)）。
- 当前实现里 `base_prompt` / `tool_guidance` 被标记为 `cacheable`，`mode_constraint` / `date_reminder` / `auto_search` 被标记为 `transient` 并注入到用户消息里（[prompt.py](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/host/src/blade_agent/host/orchestrator/prompt.py#L204)）；`PromptBuildResult` 还显式暴露了 `stable_prefix_length`（[prompt.py](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/sprightly-sparking-chipmunk/host/src/blade_agent/host/orchestrator/prompt.py#L193)）。

建议：
- 如果要保留前缀缓存优化空间，继续保留“稳定前缀”和“瞬时注入”的元数据，不一定要保留旧的 priority 系统，但至少要保留等价语义。
- 如果确定不再需要 prefix caching，就在设计里显式写明这是有意取舍，并补充性能/成本影响说明，避免后续实现者误删而不自知。
