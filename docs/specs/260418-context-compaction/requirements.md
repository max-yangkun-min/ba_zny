# 需求文档

## 简介

为通用智能体 blade-agent 增加**上下文压缩**能力：当会话消息累积到接近模型上下文窗口时，自动（或手动）将早期历史压缩为一段摘要，并把体积较大的工具结果外部化归档到文件，以便会话能够持续向前推进，而不会因为上下文溢出而卡死。

本功能面向财务、法务、市场、产品经理等非技术用户。用户视角只会感知到"正在整理对话历史"、"整理完成"、"上下文占用情况"等业务化提示，不会直接接触 token、embedding、compaction 等技术术语。

本 PR 重做当前已存在的 PR #450。#450 将压缩逻辑深度嵌入 agent loop、并采用流式 mid-turn 打断的策略，与本项目 `core` 模块"纯逻辑、无上游依赖"的约定冲突，且用户体验上存在"回答中途被打断重来"的问题。本文档按 pi-mono / codex 等主流实现的做法，将压缩编排完全放在 agent loop **外部**。

---

## 关键决策

| ID | 决策 | 理由 |
|----|------|------|
| **D-01** | 压缩编排放在 `ChatOrchestrator` 层，`core/runtime/loop.py` 不感知压缩 | loop 保持纯函数语义；契合项目 core "无上游依赖"约定；pi-mono / codex 均采用此模式 |
| **D-02** | 压缩只在 turn 边界触发，不打断正在生成的 LLM 响应 | 避免用户看到"答案被中断重来"；turn 边界触发是业界共识 |
| **D-03** | 策略形态：单一 LLM 摘要 + 保留最近 N 轮消息 + 工具结果外部化 | 实现复杂度可控；信息损失最小；与已选定的"工具归档必须要有"一致 |
| **D-04** | 工具结果归档到 `.agent/sessions/{sid}/archive/{compaction_id}/{tool_name}-{rand6}.json`。归档目录名本身就是索引（`ls` 即可列出），不再额外维护 manifest 文件 | 使用相对路径避免 session 迁移失效；文件名自解释；manifest 层冗余 |
| **D-05** | 触发方式：自动（token 占用超阈值）+ 手动（`/compact` 命令） 并存 | 自动保证"不卡住"，手动给用户主动控制权 |
| **D-06** | 压缩过程对用户可见（TUI + Web 均有状态提示），并可通过 ESC / UI 按钮中断 | 压缩可能耗时数秒到数十秒，用户需要感知与控制权 |
| **D-07** | 压缩实现组织为 Python 包 `host/sessions/compaction/`，按职责拆分为多个 ≤300 行的文件 | 遵守单文件 ≤900 行的硬限制；避免 PR #450 "主文件 + 杂物抽屉" 的反模式；每个子模块职责单一、可独立测试 |
| **D-08** | 压缩失败（LLM 调用错误、被中断等）必须可安全回滚，不破坏原有历史 | 压缩是一个可重试的"优化"操作，任何失败都不应导致会话无法继续 |
| **D-09** | token 计数分两个口径：(a) `should_run` 触发判定用"baseline (`_usage.prompt_tokens`) + 增量 rough_estimate"，尽量贴近 LLM 实际读到的 token；(b) `CompactionResult.tokens_before/after` 与 `saved_ratio` 统一用 `rough_estimate(len/4×1.3)` 保证同尺度可比。两者不可混用（不同尺度相除得出的 saved_ratio 可能是假负值） | 避免引入 tiktoken 依赖；粗估足够用于阈值；同尺度保证 UI 数字有意义 |
| **D-10** | 历史存储新增 `kind: "compaction"` 条目（复用已有 `LLM_CONTEXT_KINDS`）。原始消息仍物理保留在 JSONL 中，由 `ContextBuilder` 在构建 LLM 视图时过滤，**不打 archived 标记**（保持存储层最小化） | 追加不改写是 `JsonlHistoryStore` 原生语义；压缩可见性由视图层决定；审计能力由分支历史天然提供 |
| **D-11** | 压缩是历史上一条普通的追加事件。rewind 到压缩**之前**节点开新分支时，新分支通过 `HistoryStore.entries(branch_tip=...)` 的 parent 链回溯原生不含之后的 compaction。`checkout(position="turn_end")` 必须以"该 checkpoint 所属 turn 的尾节点"为目标：`_is_user_message_entry` 认 `kind in {message, compaction}` 都是 turn 边界（compaction 虽然 kind 不同，但 role=user、代表压缩点），**不得使用 `_deepest_descendant` 穿越 compaction 节点** | rewind 正确性不能依赖"最深后代"；compaction 是合法的 turn 边界 |
| **D-12** | 唯一配置项 `COMPACTION_RATIO`（默认 0.75）。`0` 表示禁用压缩；非 0 时：触发条件为 `token > context_window * ratio`；压缩后目标保留段 `token ≤ max(20_000, context_window * (1 - ratio))`，下限 `20_000` 防止高 ratio 下保留段过小 | 单一旋钮；下限保护避免高 ratio 导致保留段被压扁；`20_000` 源自 pi-mono 经验值 |
| **D-13** | LLM 返回 `context_length_exceeded` 错误时，走"强制压缩 → 单次重试"路径。强制压缩失败或重试仍然失败，则向用户抛出错误并保持会话可继续 | 即使估算偏差导致提前没触发，也必须有错误恢复兜底；但只重试一次避免死循环 |
| **D-14** | compaction 摘要以 `role="user"` 进入 LLM 历史，外包 `<compaction-summary>...</compaction-summary>` 标签。**不使用 `role="system"`**，避免污染全局 system prompt 层 | 与现有 `<planning-summary>` 惯例一致；system 层保持唯一 |
| **D-15** | token 估算两级策略：优先复用"最近一条 assistant 消息 `_usage.prompt_tokens`"作为基线（已在 `LLMClient` 返回的 `_usage` 字段中），加上基线之后新增消息的粗估增量 `len(text) // 4 * 安全系数`；不新增 `AgentLoopResult` 字段，host 层从 history 读取即可 | 避免改动 core 协议；精确 + 增量比全量粗估准；粗估对工具调用 JSON 偏差大，安全系数 `1.3` 兜底 |
| **D-16** | 并发控制复用现有 `_running_tasks` 机制（单 session 单 chat）。额外维护 `_compaction_tasks` 跟踪独立的 manual compaction；自动压缩发生在 `_run_chat` 内部不加额外锁；manual 发现 `_running_tasks[session_id]` 存在时返回 409 | 不引入 session-level 通用 Lock；避免 asyncio.Lock 非重入引发死锁 |
| **D-17** | compaction 条目的 `data.summary_range` 记录本次摘要覆盖的 entry_id 闭区间（`start_entry_id`/`end_entry_id`）。当 `summarized_entries[0]` 是上一次的 compaction 条目（二次压缩）时，`start_entry_id` 应展开到上次 compaction 的 `summary_range.start_entry_id`，确保 ContextBuilder 折叠时不漏掉范围前的真实原始条目 | 多次压缩的叠加安全；ContextBuilder 阶段 2 能正确跳过所有已被摘要的 entry |
| **D-18** | compaction 摘要的完整内容通过 `TurnProjection.summary_full` 字段透传给前端；流式 `compaction:end/error` 事件必须在 payload 里携带 `content`，否则流式加载的卡片无法展开完整摘要（破坏 stream-vs-history 一致性） | 前端可展开完整摘要；历史加载与流式渲染产出相同 TurnProjection |
| **D-19** | 启用压缩时（`COMPACTION_RATIO > 0`），主 `PromptBuilder` 在 system prompt 中注入一段说明：`<compaction-summary>` 中列出的 `archive/xxx/工具名-xxx.json` 是真实历史，可通过 `Read` 工具按需回读 | 闭合归档可见性链路：agent 主动知道能读，而不是被动"看到路径却不敢用" |

---

## 需求

### 需求 1 — 自动触发压缩

**用户故事：** 作为用户，我希望在长对话中智能体自动整理历史，避免我在对话过程中遇到"上下文已满"的中断。

#### 验收标准

1. 当一轮 agent loop 结束、且当前会话可见消息的估算 token 超过 `context_window * trigger_ratio`（默认 0.75）时，系统应在下一次用户输入前启动一次压缩
2. 当系统检测到刚结束的一轮因上下文溢出（LLM 返回 `context_length_exceeded` 或等价错误）而失败时，系统应立即启动一次强制压缩；压缩成功后自动重试该轮**至多一次**；若重试仍失败或强制压缩失败，应向用户抛出明确错误（"上下文整理后仍超出模型限制"），会话保持可继续
3. 当压缩正在进行时，如果用户发送新消息，系统应等压缩结束后再开始新一轮推理（不并发）
4. 配置 `COMPACTION_RATIO` 在 Engine 启动时读取并固定，运行期不热更新（修改需重启）

### 需求 2 — 手动触发压缩

**用户故事：** 作为用户，我希望在感觉对话"太长"时，主动要求智能体整理一下历史。

#### 验收标准

1. 当用户在 TUI 中输入 `/compact` 时，系统应立即对当前会话启动一次压缩（无论是否达到阈值）
2. 当用户在 Web 界面点击"整理对话"按钮时，系统应发送等价的 socket.io 事件 `chat:compact` 并触发压缩
3. 当有 agent loop 正在运行时，手动压缩应被拒绝，并向用户展示"当前有任务进行中，请先等待完成"的提示
4. 手动压缩结束后，系统应返回压缩前后的 token 占用对比给用户

### 需求 3 — 压缩策略：LLM 摘要 + 保留最近 N 轮

**用户故事：** 作为用户，我希望压缩后的对话仍然能让智能体理解之前发生的事情，并继续完成任务。

#### 验收标准

1. 当压缩被触发时，系统应将会话历史划分为"早期段"（将被摘要）和"保留段"（最近消息），保留段 token 上限为 `max(20_000, context_window * (1 - ratio))`
2. 当生成摘要时，系统应调用 LLM，输入包含：system prompt、早期段序列化文本、摘要任务指令；LLM 必须返回一段结构化摘要，包含：用户目标、关键决策、已完成的工作、待办事项、关键事实
3. 当摘要生成成功时，系统应在历史中追加一条 `kind: "compaction"` 条目，其 `message.role = "user"`，`message.content` 包在 `<compaction-summary>...</compaction-summary>` 标签内；条目数据字段包含 `compaction_id`、归档目录相对路径及其中的文件名列表
4. 当 `ContextBuilder.build_llm_context()` 读取历史时，若存在 compaction 条目，应只保留"最新 compaction 条目 + 其后的消息"进入 LLM 上下文；早期原始消息物理保留在 JSONL 中，但不进入视图
5. 当保留段的起点落在某轮 assistant 消息中间时，保留段起点应**向前对齐到该轮 user 消息**，不做 split-turn；若整个保留段预算不足以容纳最后一轮，整轮仍完整纳入保留段（宁可暂时超预算，也不破坏单轮完整性）

### 需求 4 — 工具结果外部化归档

**用户故事：** 作为用户，我希望智能体压缩时能把大的工具调用结果（如文件内容、命令输出）单独存起来，既减少上下文占用，又能在需要时回看。

#### 验收标准

1. 当压缩执行时，系统应**仅**识别早期段中由 `RunSkillTool` 产生的大工具结果（序列化 > 2KB）。其它工具（`Read`、`Bash`、`GetSkillContent` 等）的结果不归档——要么可重新调用、要么是静态内容，无须持久化。归档写入 `.agent/sessions/{sid}/archive/{compaction_id}/{tool_name}-{rand6}.json`，其中 `tool_name` 优先从 RunSkillTool `content` 的 `tool_name` 字段提取（业务工具名如 `add_scenario_unit`），无法提取时退化为 `RunSkillTool`；`rand6` 为 6 位十六进制随机码
2. 当摘要 prompt 构造时，系统应把当次压缩的归档目录相对路径以及目录下的文件列表注入 prompt，指示 LLM "若历史工具结果需要回看，可引用对应路径"，不再额外维护 manifest 文件
3. 当 agent 在后续轮次需要回看归档时，应通过现有的 `Read` 工具读取归档文件（路径由摘要文本给出）
4. 当 session 被复制/迁移到其他位置时，归档文件应随 session 目录一起移动并保持可用（相对路径）

### 需求 5 — 用户可见性与中断

**用户故事：** 作为用户，我希望在压缩发生时能看到进度提示，如果等得不耐烦可以中断。

#### 验收标准

1. 当压缩启动时，系统应发出 `compaction:start` 事件，包含 `compaction_id`、`tokens_before`、`trigger`（"auto" | "manual" | "forced_retry"）。预计耗时不强制提供（LLM 响应时间不可预知）
2. 当压缩进行中时，TUI 应显示"正在整理对话历史..."状态；Web 应在对话流上方显示一个带进度指示的卡片
3. 当压缩完成时，系统应发出 `compaction:end` 事件，包含 `compaction_id`、`tokens_before`、`tokens_after`、`saved_ratio`（= 1 - tokens_after / tokens_before）、`archived_count`
4. 当用户在 TUI 按 ESC 或在 Web 点击"取消整理"按钮时，系统应发出 `compaction:abort` 信号
5. 当压缩被中断时，系统应回滚所有尚未持久化的变更，保持会话历史与压缩前完全一致
6. 当 Web 前端显示 token 占用指示条时，占用比例达到 `trigger_ratio` 前 10% 应以黄色预警，达到 `trigger_ratio` 应以红色提示即将自动整理

### 需求 6 — 失败回滚与可重试

**用户故事：** 作为用户，即使压缩出错，我也希望对话能像什么都没发生一样继续下去。

#### 验收标准

1. 当 LLM 摘要调用失败（超时、错误、返回空）时，系统应记录失败原因、不修改历史、允许下一次触发重试
2. 当归档文件写入失败时，系统应不写入 `compaction` 条目、清理已写入的部分归档文件、保持历史不变
3. 当用户中断压缩时，系统应执行与失败回滚相同的清理
4. 当压缩失败后用户继续对话、且 token 仍然超阈值时，系统应在下一轮边界再次尝试压缩
5. 当**跨压缩尝试**（非单次调用内部重试）连续 3 次失败时，系统应降级使用"截断 fallback"（直接丢弃早期段，仅追加一条 placeholder `<compaction-summary>早期对话因整理失败已省略，归档目录：archive/{compaction_id}</compaction-summary>` 条目），并向用户提示降级。失败计数以 session 为单位持久化在 `.agent/sessions/{sid}/compaction_state.json`

### 需求 7 — 流式与历史一致性

**用户故事：** 作为用户，无论我是打开一个正在进行的会话，还是加载一个已有的会话历史，我看到的对话内容必须完全一致。

#### 验收标准

1. 当 Web 前端通过 WebSocket 订阅实时流时，压缩事件应以 `turn:patch` 的形式插入到对应 turn 位置
2. 当 Web 前端通过 REST 加载历史会话时，压缩事件应通过 `ProjectionBuilder` 生成相同结构的 patch
3. 当同一个会话在流式加载和历史加载两种通道下渲染时，压缩相关的 UI 元素（摘要气泡、归档文件链接、token 变化）必须完全一致

### 需求 8 — 模块组织与代码规模

**用户故事：** 作为维护者，我希望压缩功能的代码结构清晰、每个子模块职责单一，便于后续迭代。

#### 验收标准

1. 当压缩模块被实现时，应位于 `host/src/blade_agent/host/sessions/compaction/` 包下
2. 当该包被拆分时，应按职责独立为：`compactor.py`（主流程）、`token_budget.py`（token 计数+阈值）、`summarizer.py`（LLM 摘要）、`archive.py`（工具归档）、`cut_point.py`（保留边界）、`types.py`（数据类型）、`__init__.py`（对外 API）
3. 当任一子模块被实现时，其单文件行数必须不超过 900 行（CI 硬限制），且目标保持在 300 行以内以提升可读性
4. 当任一子模块被实现时，应能独立进行单元测试，测试文件按相同结构放在 `tests/compaction/` 下
5. 当压缩模块被集成到 `ChatOrchestrator` 时，orchestrator 对压缩的调用应只依赖 `compaction/__init__.py` 暴露的 API，不得跨层引用内部子模块

### 需求 9 — 配置与可调性

**用户故事：** 作为运维 / 超级用户，我希望用一个旋钮控制压缩的激进程度，或者完全关闭它。

#### 验收标准

1. 当 `.env` 或 `EngineConfig` 中设置 `COMPACTION_RATIO` 时，系统应在 Engine 启动时读取该值（默认 `0.75`），合法范围 `[0, 1)`；非法值记 warning 并回退到默认
2. 当 `COMPACTION_RATIO = 0` 时，系统应完全禁用压缩：自动触发不生效；`/compact` 手动命令（TUI）和 `POST /api/sessions/{sid}/compact`（server）均应返回"压缩已禁用"提示，且**不调用任何 LLM**
3. 当 `COMPACTION_RATIO > 0` 时，自动触发条件为 `当前 token > context_window * ratio`，压缩后保留段 token 目标上限为 `max(20_000, context_window * (1 - ratio))`
4. 当配置之外的其它参数（保留 token 数、摘要模型等）需要使用时，统一由 `COMPACTION_RATIO` 推导或复用当前会话的主 LLM，不引入额外环境变量

### 需求 10 — 与时间旅行（rewind/分支）的交互

**用户故事：** 作为用户，即使会话已经被压缩过，我仍然希望能够回到过去的某个节点开启新的探索分支；如果回到压缩发生之前的节点，我希望新分支里早期对话完整可见。

#### 验收标准

1. 当一次压缩完成时，`kind: "compaction"` 条目应作为当前分支尾部的一个普通历史事件被追加，不改变已存在的历史条目
2. 当用户 `/rewind` 到某个压缩**之前**的历史节点并开启新分支时，`ContextBuilder` 为新分支构建的 LLM 上下文应包含该节点之前的完整原始消息，不应包含任何已发生的压缩摘要
3. 当用户 `/rewind` 到某个压缩**之后**的历史节点并开启新分支时，新分支应继承在它之前发生的全部压缩条目，归档文件以只读方式被新分支共享
4. 当一个 `compaction_id` 对应的归档目录在多个分支间共享时，任何分支都不得修改或删除该目录，归档文件的生命周期仅与原始压缩事件绑定
5. 当用户在新分支中再次触发压缩时，新的压缩生成新的 `compaction_id` 和新的归档目录，不影响其他分支

---

## 非目标（Out of Scope）

以下内容在本次迭代**不做**，后续可单独立项：

- **分段 budget 策略**（codex 风格，Current / Recent / Workspace / Notes 分配）：实现复杂度翻倍，收益不明，`cut_point.py` 留扩展点
- **跨会话记忆 / RAG 化历史**：属于 `MemoryStore` 的职责，不在压缩范围内
- **单次工具调用返回 200k+ token 的工具层面裁剪**：属于各 `ToolProvider` 自身的职责（读文件分页、命令输出截断），独立优化
- **摘要质量的自动评估指标**：第一版靠人工抽检，后续再考虑自动评估
- **多个压缩策略热切换 UI**：配置层面可切，但不提供 UI
