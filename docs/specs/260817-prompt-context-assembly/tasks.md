> 会话模板机制及旧字段已退出；本文相关描述仅为历史设计，当前身份与升级方案见 [退出设计](../261012-remove-session-template-fields/design.md)。

# 实施计划

> 按可验证的行为边界拆 PR，不按 Python/前端层级拆。每个阶段交付一项完整能力，并在 PR 描述中写明本阶段不做什么。开始前重新执行 coverage scan，确认主聊天、循环内 step、子智能体、token 估算、rewind、replay、compaction、WebSocket 与 REST 历史均已覆盖。
>
> 不保留旧 `PromptBuilder` 作为逐字对拍 oracle。任务 1 先落 golden snapshot，后续每步显式更新它，用 diff 说明这一步改变了什么。

- [ ] 1. 建立 Prompt Registry 并收敛全部组装入口
  - **主要文件**: `host/prompting/{types.py,registry.py,assembler.py,bootstrap.py}`, `host/orchestrator/{prompt.py,chat.py}`, `host/_engine_fork_helper.py`, `host/_engine_token_count.py`
  - **做什么**:
    - 定义 `AssembleContext`、`SystemSection`、`ContextContribution`、`ContextResult` 三态、`AssembledPrompt` 和 trace 类型。
    - 实现 `section()` / `context()` 注册、重复 name 校验、有限 order 校验、Registry freeze 和 `(order, name)` 稳定排序。
    - 把当前 `_join_parts()` 的 system 片段映射为具名 Section；`user_message_injections` 保持现状不动。
    - `_engine_fork_helper.py` 末尾额外拼接的 child skill layer 纳入同一 order 表。
    - 主聊天初始组装、`_refresh_system_prompt`、子智能体、token 估算统一构造 `AssembleContext`；明确 token 估算是精确复用还是刻意近似，近似要在类型和诊断里标明。
    - 落 golden snapshot：主/子智能体 × Mode × Headless × Solution/无 Solution × 遗留 `SessionTemplate`。
  - **完成标准**:
    - golden snapshot 与迁移前逐字一致。
    - grep 不再发现入口直接调用 `_join_parts()` 或对 system prompt 额外做 `"\n\n"` 拼接。
    - 重复 name、非法 order、相同 order 的确定性排序测试通过。
    - 不修改 history schema、Context 注入方式和 UI。
  - **需求**: 1, 2, 10, 11

- [ ] 2. 把 Prompt 文案所有权迁回领域模块
  - **主要文件**: `host/tool_host/prompt_contribution.py`, `host/skills/prompt_contribution.py`, `host/solutions/prompt_contribution.py`, `host/sessions/modes/prompt_contribution.py`
  - **做什么**:
    - Tool、Skill、Solution、Mode 各自注册 System Section。
    - `bootstrap.py` 只调用各领域的 register 函数，不保存业务文案。
    - Tool guidance 只根据本轮模型真正可见的最终工具集合生成。
  - **完成标准**:
    - 中央 prompting 内核不 import 具体 Tool 名、Solution ID 或 Mode 分支文案。
    - golden snapshot 不变。
  - **需求**: 1, 11

- [ ] 3. 建立 `kind: context` 条目、可见性查询与投影状态机
  - **主要文件**: `host/prompting/context_projector.py`, `host/sessions/context.py`, `host/sessions/compaction/{cut_point.py,summarizer.py}`, `host/tests/test_context_builder.py`
  - **做什么**:
    - 新增 `kind: context` 条目和 `ContextSource` envelope；revision 基于渲染后的模型可见内容 + source。
    - `LLM_CONTEXT_KINDS` 纳入 `context`；`_entries_to_messages()` 转成 user message 并打 `_context: true` 内部标记，source/data 不发给 Provider。
    - 用 `build_llm_context_entries()` 实现最新可见 Context 查询（只查可见历史，不扫原始 JSONL）。
    - 实现 `published` / `retained` / `removed` 三态状态机，`reason` 用 session 级内存缓存区分 initial / changed / rehydrated。
    - `Unavailable` 保留上一次可见值，绝不生成 `removed`。
    - **compaction turn 边界**：`find_cut_point()` 按 `_context` 标记排除，只有直接用户消息构成 turn。
    - **compaction 摘要输入**：折叠范围照常覆盖 Context 条目，但摘要生成排除它们。
    - 用通用测试 Context 覆盖 branch、compaction folding、旧历史无 source 和删除。
  - **完成标准**:
    - 三条 Context 加一条用户消息只算一个 turn。
    - 摘要正文不含 Context 内容；压缩后下一次 pre-request 恢复。
    - 同 revision 可见时不追加条目；变更和删除使用完整 replacement。
    - renderer 抛异常不产生墓碑。
  - **需求**: 2, 7, 8, 10

- [ ] 4. 实现原子开步与 pre-step 投影
  - **主要文件**: `core/runtime/loop.py`, `core/hooks.py`, `host/orchestrator/{chat.py,chat_hooks.py}`
  - **做什么**:
    - 在 `agent_loop()` 之上定义 `open_step()`：assemble → project → 按 order 落 Context 条目 → 落直接用户消息 → 用结果 tip 构建初始 conversation。`request.message is None` 的续跑路径走同一操作，跳过落用户消息那步。
    - 后续 step 走 loop 内 request hook，只能在已闭合 tool result 之后追加条目。
    - 处理 compaction hook 与 Context hook 的确定顺序，确保 compact 后同一次请求能恢复 Context。
    - contributor 不直接获得 HistoryStore、EventHandler 或 Provider adapter。
  - **完成标准**:
    - 读真实 `JsonlHistoryStore.parent_id` 链断言首轮顺序为三条 Context 后接直接用户消息。
    - 工具调用过程中 Context 更新不破坏 assistant tool_call 与 tool result 邻接。
    - 同一用户 turn 内文件或 runtime 变化可在下一 step 生效。
  - **需求**: 2, 3, 7, 8

- [ ] 5. 迁移 skill-catalog 与 runtime-context
  - **主要文件**: `host/skills/prompt_contribution.py`, `host/prompting/builtin/runtime.py`, `host/orchestrator/{prompt.py,port_context.py}`
  - **做什么**:
    - 动态 `<available_skills>` 从 system prompt 移到 order 200 的 `skill-catalog` Context；稳定的 Skill 工作原则留在 System Section。
    - cwd、runtime home、网络、检索工具、services/ports、env keys、日期、workspace tree 合并成 order 300 的 `runtime-context` Context，直接调用现有 Server provider，不新增 runtime YAML。
    - 日期按天取整，避免每轮无意义重发。
    - 定义完整 snapshot 与 removed 文案。
  - **完成标准**:
    - 对相同 Solution/Mode/工具集合，动态运行状态和 Skill 变化不再改变 system prompt。
    - Skill resync、可见工具变化触发 `published`；未变化不重复发布；压缩后恢复。
    - 主/子智能体根据各自可见 Skill 得到不同 catalog。
  - **需求**: 1, 2, 3, 7

- [ ] 6. Codex 风格 Instruction discovery、安全软链接与整体上限
  - **主要文件**: `host/instructions/{types.py,discovery.py,reader.py,renderer.py}`, `host/paths.py`
  - **做什么**:
    - 发现 Home、Session Solution、BizRole 和 Workspace 项目根到 cwd 的说明文件；每目录按 `AGENTS.override.md` → `AGENTS.md` → `CLAUDE.md` 选一个。
    - 使用 Workspace 边界内的项目根；找不到 marker 时只检查 cwd。
    - 允许目标仍在授权根内的软链接；拒绝越界、悬空、循环和非普通文件；实现防检查后替换的安全读取。
    - 记录 discovered path、resolved target、scope 和拒绝原因；多个发现路径指向同一 canonical 文件时去重。
    - 实现合并后的整体字节上限：按来源顺序保留前面的文件、截断后面的，在模型可见内容和诊断中同时标明。
  - **完成标准**:
    - Codex 发现规则、CLAUDE fallback、多层合并、整体截断和所有软链接用例通过。
    - 不放宽现有单文件读取保护；读取失败走 `Unavailable`，不阻断整个聊天请求。
  - **需求**: 4, 5

- [ ] 7. 迁移全部 AGENTS.md 类内容到 agent-instructions Context
  - **主要文件**: `host/instructions/prompt_contribution.py`, `host/solutions/{prompt_renderer.py,registry.py}`, `host/orchestrator/prompt.py`, `host/_engine_fork_helper.py`, `host/fork_resume.py`
  - **做什么**:
    - Instruction contributor 渲染一条完整 order 100 baseline，保留文件边界和 agent-visible path。
    - Solution/Role 使用 Session snapshot 与 setup snapshot，不回读可变源。
    - 从 system prompt 删除 sandbox/home/workspace/Solution/Role 的 AGENTS.md 正文和包装器。
    - **子智能体**：共用同一 Registry 渲染 Context，按 order 一次性拼进 `user_prompt_parts`，排在 `# 你的任务` 之前；不写 `kind: context` 条目、不做投影。`fork_resume.py` 沿用同一条拼接。
    - 审计全部内置 `AGENTS.md.j2`，把平台安全、权限、不可逆操作和核心身份这类必须按 system 生效的短规则移到具名 System Section 或既有 enforcement；业务方法继续留在模板/Skill 里。
    - 更新"AGENTS.md.j2 是系统提示词"的旧文案。
  - **完成标准**:
    - golden snapshot 和 grep 确认 system prompt 不含 AGENTS.md/CLAUDE.md 正文。
    - 新旧 Session 下一次请求都能取得完整 baseline；说明文件变化在下一 step 生效，压缩后从文件恢复。
    - 子智能体和暂停恢复拿到的 Context 顺序一致。
    - Solution 创建工具和文档不再承诺 `AGENTS.md.j2` 进入 system prompt。
  - **需求**: 4, 5, 6, 7, 10

- [ ] 8. 收敛 Provider 兼容层
  - **主要文件**: `core/runtime/loop.py`, `host/llm/{messages.py,repair.py,payload_log.py}`
  - **做什么**:
    - 移除 core runtime 的相邻 user 合并，只保留 host repair 管线这一层。
    - 请求准备层消费带 `_entry_id` 的内部表示，产出 repair 记录后剥掉全部内部字段（`_entry_id`、`_context`、source、display、revision）。
    - 把 Assembly trace 与 repair 映射写进 `PayloadLoggingLLMClient` 的 `decision_trace`。
    - 验证多模态 direct user message 与前置 Context 合并时图片下标和文本顺序正确。
  - **完成标准**:
    - Canonical history 保留独立 Context；严格交替 Provider 收到合法消息。
    - 同一 request ID 能从 payload log 串起 Assembly → Canonical → Wire；普通 history 不被 adapter 回写。
  - **需求**: 3, 8, 9

- [ ] 9. Projection、SDK 与内置 Web
  - **主要文件**: `host/projections/{types.py,_state.py,_context.py,_history_dispatch.py,builder.py}`, `web/packages/agent-client/src/{schemas,shared/projection}/*`, `web/packages/agent-react/src/components/ContextCard.tsx`, `web/apps/web/src/agent/components/chat/*`
  - **做什么**:
    - `TurnKind` 增加 `context` 及相关字段；Chat 实时持久化时发标准事件，History bootstrap 从 `kind: context` 生成相同 projection。
    - Context 不显示成普通用户气泡，也不参与真实用户消息 optimistic reconciliation。
    - agent-client 定义 Context schema、显示映射和状态判定；agent-react 渲染"项目说明""可用能力""当前工作环境"折叠卡片。
    - 内置 Web 消费同一判定实现相同行为；保持业务语言，不显示 `source.kind`、revision、role merge 等技术词。
    - 检查 `src/agent/` 不反向 import `@/components` 等 browser-extension 无法解析的路径。
  - **完成标准**:
    - 同一 Context 的 WebSocket patch 与 REST 历史 projection 深度相等。
    - 判定逻辑只有一份共享实现，或两处同名同签名并互相注释。
    - apps/web、agent-react 和 browser-extension 构建通过。
  - **需求**: 6, 9

- [ ] 10. 兼容验证、清理与全量回归
  - **主要文件**: `host/orchestrator/{prompt.py,replay.py,whatif_rerun.py}`, 冻结 fixture, `docs/specs/260524-agents-md-injection/*`, `docs/specs/260506-solution-architecture/*`, `docs/manual-test-plan.md`
  - **做什么**:
    - **冻结迁移前会话 fixture**（DB + JSONL）作为发版门禁：general chat、builtin/hub/session-snapshot 三种 Solution 来源、虚拟 setup snapshot、已压缩历史、rewind 后的分支、`message=None` fork 续跑。每个通过真实 `SessionManager` 打开并继续一轮，断言旧条目逐字节不变。
    - Replay 确认不复制 `kind: context`，转自主后第一次请求发布 baseline。
    - Rewind 后按 branch tip 和权威文件系统重投影。
    - 删除旧 AGENTS.md system wrapper、固定 `_join_parts()` 和已迁移的动态 system 段；保留必要兼容导出后在单独提交移除。
    - 给旧 spec 加 superseded 说明，不篡改历史决策正文；更新开发文档和测试计划。
    - 跑 Python 测试、ruff、前端 typecheck/lint/tests、SDK 类型生成检查和 browser-extension 构建；验证 6 个分片并集与默认 collection 一致，失衡时按仓库流程串行刷新 `.test_durations`，不手改文件。
    - 用真实会话检查 system prompt 变短且对同一配置逐字稳定、Context 卡片、compaction 恢复、Provider wire repair。
  - **完成标准**:
    - 全部冻结 fixture 能打开并继续对话，旧条目未被改写。
    - 运行链路只有一个 Prompt Assembly 和一个 Context Projection 入口。
    - 文档不再把当前 AGENTS.md/Skill catalog/runtime context 描述为 system prompt。
    - 流式/历史一致性、主/子智能体、daemon/sandbox、REST/Socket.IO、replay/rewind 全部有验证记录。
  - **需求**: 全部
