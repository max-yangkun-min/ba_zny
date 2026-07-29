# BA 提示词分析：对照 Claude 5 时代 Context Engineering 新规则

> 分析日期：2026-07-27
> 参考：[The new rules of context engineering for Claude 5 generation models](https://claude.com/blog/the-new-rules-of-context-engineering-for-claude-5-generation-models)
> 范围：Blade Agent 运行时注入给 LLM 的全部提示词（系统提示、Solution/Mode 提示、工具描述、Skill 描述）

## 简介

博客的核心转变是**从"给规则"转向"给判断"**：为 Opus/Fable 5 这代模型，Claude Code 官方删掉了 80%+ 的系统提示词而 coding eval 无损失。本文把博客的五条原则逐一对照 BA 现状，列出可落地的改进点，每项都带代码引用。

博客五条原则：

1. **系统提示最小化、讲原则而非列规则**（"Write code that reads like the surrounding code" 优于 "DO NOT add comments"）
2. **消除跨层重复/冲突指令**（同一条指令不要在 system prompt、CLAUDE.md、skill 里各说一遍）
3. **用可表达的工具接口代替嵌在描述里的用法示例**（"think about the design of your tools... what parameters does Claude have and how can they be more expressive"）
4. **渐进式披露**（deferred loading，按需加载而非全量前置；"a tree of files that can be loaded at the right time"）
5. **一条规则只说一次**（新模型不需要多角度反复强化）

**重要前提**：BA 的 `CLAUDE.md` 在哲学层面已经完全站在这一边（agent-native、"优先提示词而非后端编排"、"把智能体当可信协作者而非攻击者"）。问题出在**执行层面**——实际提示词里仍有刚性规则、跨层重复、把示例塞进描述的做法，这些恰好违背了 BA 自己写下的原则。因此本文的改进项本质是"让实现追上已声明的哲学"。

---

## 落地状态与评审修正（更新于 2026-07-28）

**已在本 PR 落地：**

- **P0-1 ✅ 已完成**：`_ASK_USER_QUESTION_HINT` 已从 `prompt.py` 删除（约束已由 base_prompt 承载）。
- **P4-4 ✅ 已完成**：solution-app 协议三处 `write_file` 已改为实际工具名 `Write`。并连带修复其暴露的**隐藏冲突**——该协议此前即使在 planning 模式也注入，而 planning 只允许写 `PLAN.yaml`（`file_ops.py:validate_planning_write_path`），改成真实 `Write` 后会产生必被拒的写调用；执行模式的子智能体还会从平台通用协议和 `smart_bid` Role 提示两处继承进度指令，与父智能体争用 `.ui/state.json`。现已将两处指令都**限定只向执行模式的根智能体注入**。
- **P0-2 ✅ 部分完成**：仅精简了 Read 工具 `description` 的重复尾部（其 OfficeCLI/DuckDB/分页指引在 `<tool-guidance>` 有权威且被测的副本）。**未**对其它工具做统一缩短——见下方修正。

**评审修正（Codex review，均已采纳）：**

1. **P0-2 收窄**：不要"统一缩短所有工具 description"。`CD` 等工具在 `_build_tool_guidance()` 中**没有**独立规则，`tool_guidance` 只是回显其 description；缩短它会丢失"永久改变整个 Session、仅用户明确要求时调用"等唯一 LLM 可见安全语义。正确做法是**保留 schema 中的权威 description，停止在 `<tool-guidance>` 中机械回显**，只对"guidance 已在 tool_guidance 另有权威副本"的工具（如 Read）去重。
2. **P1-2 已实现**：planning 模式的 `Write` 已调用 `_plan_skill_validators.normalize_plan_yaml()` → `validate_plan_yaml()` 并在失败时拒绝写入。"schema 校验移到代码"**已经存在**，P1 真正待办只剩"是否精简提示中的 schema 描述文字"。
3. **P2 现状即渐进式披露**：`<available_skills>` 的 `path`/`tool_command` **不能删**。执行模式不暴露只供规划用的 `ReadSkill`，普通 `Read` 又无法把 Skill ID 解析成文件位置；去掉 `path` 会让执行模式无法按需读 `SKILL.md`，去掉 `tool_command` 会让代码型 Skill 失去调用入口。当前"元数据索引 + 按 path 读全文"**本身就是**渐进式披露，P2 应改为"是否收窄每条 description 长度"，而非砍定位字段。
4. **P4-1 需先验证再定级**：不能仅凭无 `cache_control` 断定前缀"未缓存"——部分 OpenAI 兼容 provider 会自动缓存重复前缀，且仓库已在 `llm/payload_log.py::_extract_cached_tokens` 读取 `usage.prompt_tokens_details.cached_tokens` 统计命中。定为最高杠杆前**应先看这些现有指标**，否则可能给已生效的自动缓存徒增不兼容的 provider 分支。
5. **P4-2 保留子智能体的 Solution/Role 上下文和 Skill 元数据目录**：`Agent` 用于**未绑定 skill_id** 的 Solution 业务子任务时，`_engine_fork_helper.py` 传入的 Solution/Role 顶层提示是子智能体获知角色与业务约束的**唯一可靠来源**（父系统提示不会复制进任务描述）；父智能体仅在任务 prompt 中列出 Skill 名称时，子智能体也只能靠 `<available_skills>` 的 `path`/`tool_command` 定位和执行 Skill。精简子智能体上下文时应保留这两部分，除非先建立确定性的业务约束转交和 Skill 名称解析机制。

以下正文中带旧措辞的条目（P1-2 的"应由写入代码做"、P4-1 的"无 prompt cache"等）以本节修正为准。

---

## 现状概览：提示词组装结构

系统提示按固定顺序拼装（`host/src/blade_agent/host/orchestrator/prompt.py:251-378`）：

```
base_prompt                    # DEFAULT_BASE_PROMPT (~53 行) 或 DEFAULT_NO_SKILL_BASE_PROMPT
+ agent_identity               # <agent-identity>
+ top_level_prompt             # Solution/Role AGENTS.md.j2（Jinja2 渲染）
+ mode.prompt                  # planning 63 行 / executing 空
+ tool_guidance                # 按工具集动态构建
+ skills_prompt                # <available_skills> 全量前置
+ _ASK_USER_QUESTION_HINT      # 非 headless 时
+ _COMPACTION_ARCHIVE_HINT     # 启用压缩时
+ memory / cwd / tree / agents_md / runtime / env / headless / date / solution_app_ui
```

完整组装后约 200–400+ 行，取决于工具数、技能数、Solution 类型。

---

## P0 — 确定性重复，纯 token 浪费（应直接删）

### P0-1 `AskUserQuestion` 强制指令在同一个提示词里出现两次

**违反原则 ②/⑤。**

- `prompt.py:52`（`DEFAULT_BASE_PROMPT_COMMON` 内）：
  > **询问用户时必须使用 `AskUserQuestion` 工具**：任何需要用户做选择、确认方向、澄清需求或提供信息的场景，都必须调用 `AskUserQuestion` 工具，禁止用纯文字提问……
- `prompt.py:127-131`（`_ASK_USER_QUESTION_HINT`）：几乎逐字相同。

非 headless 的父会话**两者都注入**（`prompt.py:336-369` 组装 + 条件 `if not headless`）。这是逐字重复。

**改进**：删除 `_ASK_USER_QUESTION_HINT` 整块及其注入点，只保留 base 里那一条。headless 时本就不注入该 hint，删除不影响 headless 行为。

### P0-2 工具 `description` 与 `tool_guidance` 段落重复讲同一件事

**违反原则 ⑤。**

系统提示的 `_build_tool_guidance()`（`prompt.py:419-501`）已经讲了 Read/Write/RenderHtml 的决策指引，但工具自身 `description` 又复述一遍：

- Read：`file_ops.py:469-515`，15+ 行 OfficeCLI/DuckDB/offset-limit 指引，与 tool_guidance 的 Read 段（`prompt.py` 内 Read 指引）重复。
- Bash 后台规则：`bash.py:273-276, 342-350` 复述了 base_prompt 的 BgBash 约束（`prompt.py:50`）。
- Workspace CD "重操作"：`workspace.py:72-102`（~230 字）。
- SkillRead "别搜 Hub"：`skill_read.py:36-60`，复述系统提示的技能列表说明。

**改进（已按评审收窄）**：**只对 `tool_guidance` 已另有权威规则的工具**（如 Read）去重——把重复陈述从其 `description` 尾部删掉，保留 tool_guidance 的权威副本。**不要**对没有独立 tool_guidance 规则的工具（如 `CD`：tool_guidance 只回显其 description）做统一缩短，否则会丢失其唯一 LLM 可见语义。更彻底的方向是停止在 `<tool-guidance>` 中机械回显每个工具的 description（schema 里已有），但这会影响"仅靠 description 提供指引"的 MCP 工具，属需单独决策的设计变更。Read 一项已在本 PR 落地。

### P0-3 通用约束在 base 与 child 各写一份，措辞已漂移

**违反原则 ②，且措辞漂移是 bug 温床。**

| 规则 | base 位置 | child 位置 |
|---|---|---|
| pnpm 默认 | `prompt.py:48` | `prompt.py:114` |
| 禁止编造数据 | `prompt.py:47` | `prompt.py:113` |
| BgBash 后台命令 | `prompt.py:50-51` | `prompt.py:115-116` |

两处措辞已经略有差异（base 的 BgBash 条目多了"运行 watch/dev server"和"否则系统无法追踪状态和日志"，child 精简）。child 是独立提示词，其**独有**约束（如"禁止再派生子智能体" `prompt.py:112`）必须保留；但上述**通用**约束应抽成共享常量被两处引用，避免各自维护副本导致漂移。

**改进**：抽取 `_COMMON_BEHAVIOR_RULES` 常量，base 与 child 都引用；child 只追加自己独有的身份/沟通规则。

> 仅 P0-1、P0-2 两项，父会话每轮提示词就能省下约 20–30 行且零行为损失——正是博客"删 80% 无损失"的同类操作。P0 全部是提示词文本层面的小手术，配合 `uv run pytest` 即可验证。

---

## P1 — 刚性规则 → 判断式表述（原则 ①）

**必须分清两类，不能一刀切。**

### 保留刚性：平台安全不变量（有确定性 enforcement 兜底）

这些是 `CLAUDE.md` 明确要求"强制"的，**不动**：

- planning 模式只读：提示 `sessions/modes/planning.py:8-9` + 白名单 `tool_filter`（`planning.py:75-87`）
- headless 自动审批边界（`tool_host/headless.py`）
- 租户隔离、鉴权、密钥边界

### 软化为原则：风格/工作方法类规则

| 现状（刚性） | 位置 | 建议（判断式） |
|---|---|---|
| planning "这条约束优先于你收到的其他指令" | `planning.py:9` | **对抗性措辞**，而 `tool_filter` 白名单已物理拦截写操作。按 BA 自己"把智能体当可信协作者而非攻击者"的原则（`CLAUDE.md` Agent-native 设计原则），enforcement 交给 tool_filter，提示只需说明"当前是只读规划阶段"，删掉"优先于其他指令"的对抗框架 |
| planning 3 阶段 + PLAN.yaml 逐字段 schema（63 行） | `planning.py:7-69` | **注意：schema 校验已在代码实现**（`Write`→`normalize_plan_yaml()`→`validate_plan_yaml()` 失败即拒写），无需重做。真正待办只剩"提示词里是否精简这段 YAML 规格描述"——目标和字段语义讲清即可，不必把完整规格每轮塞进提示 |
| 开场不要"检查状态" | `prompt.py:46` | 已接近原则式，可并入"只在真正需要信息或执行动作时才调用工具"（`prompt.py:420` 附近的 tool_guidance 基础规则），减少一条独立禁令 |

### Solution 固定步骤序列：改"禁令"为"依赖说明"

`smart_bid/skills/bid_generate/SKILL.md:70,74`（"严禁跳过任一步骤"、9 步严格顺序）、`night_build/roles/default/AGENTS.md.j2`（11 步流水线）、`app-dev/roles/default/AGENTS.md.j2:5-12`（"确认模板 ID → 落地 → 装依赖 → 启动 → 验证 → blade ui" 连续动作链）。

这类**大多是真实数据依赖**，例如 `bid_generate/SKILL.md` 明确写"步骤 4 依赖步骤 3 的产物"。因此：

**改进不是删步骤，而是把"禁止跳过"改写成"为什么不能跳过"**——解释依赖关系比下禁令更符合新模型的工作方式（模型理解了依赖就不会跳）。这正是博客 "design over rules" 的精神。结构保留，措辞去刚性化。

---

## P2 — 渐进式披露：BA 最大的结构性差距（原则 ④）

**博客最强调、BA 差得最远的一点。**

`<available_skills>` 目前**全量前置注入每一轮提示**（`prompt.py:546-651`）。所有本地技能的 id/description/path/tool_command 每轮都列一遍，成本与"可用技能总数"线性挂钩，而非"实际用到的技能数"。

BA 其实**已经有一半的零件**：planning 模式的只读 `ReadSkill`（`tool_host/skill_read.py`）就是"按 ID 拉全文"的渐进式披露范例。

> **评审修正**：当前 `<available_skills>` **本身就是**渐进式披露——它是"元数据索引（id/description/path/tool_command）+ 按 path 读全文"。因此 P2 的真正空间是**收窄每条 description 的长度**，而**不是**砍掉定位字段。`path`/`tool_command` 不能删：执行模式不暴露只供规划用的 `ReadSkill`，普通 `Read` 又无法把 Skill ID 解析成文件位置；去掉 `path` 会让执行模式无法按需读 `SKILL.md`，去掉 `tool_command` 会让代码型 Skill 失去调用入口。

**改进方向（修正后）**：

1. 保留 `<available_skills>` 的索引结构与 `path`/`tool_command`，只**压缩每条 description 到一句话**，让"每轮成本"随技能条目数增长得更慢。若要进一步"按需才列出某些技能"，需先设计一个**执行模式可用的 ID→路径解析接口**（因为执行模式没有 `ReadSkill`），这是前置条件。
2. `DEFAULT_SKILL_GUIDANCE_PROMPT`（`prompt.py:70-95`，27 行 map-reduce/子智能体教程）可评估是否下沉为按需读取，而非每轮占 27 行。

**注意**：涉及数据流/新接口的改动影响面大。按 `CLAUDE.md`"显著影响架构的选择先与用户确认"，应先立 spec（`docs/specs/YYMMDD-progressive-skills/`）讨论边界再实现。

---

## P3 — 工具接口表达力 vs 嵌入示例（原则 ③）

### 可优化

- `RenderHtml`（`tool_host/html_render.py:20-72`）把整段 HTML+按钮事件示例（~200 字）塞进 description。这类结构复杂、易写错的工具，示例有价值（博客不禁止），但可把示例移到一个可 `Read` 的参考文件，description 里只留指针。

### BA 已做对的正面案例（保留、可作为范本推广）

- `TOOL_INTENT_DESCRIPTION`（`tool_host/tool_intent.py:3-8`）统一注入所有工具的 `description` 参数，教"观察→决策"的推理模式而非工具机械用法。
- `WebFetch` 的 prompt 参数用"5 个词以内"（`tool_host/webfetch.py:45`），符合 `CLAUDE.md`"长度限制用词数而非字数"规定。
- Search 的 `count:1-20`（`tool_host/search.py:83`）、RenderHtml 的 `target` enum、height range——用可表达的参数约束代替文字说明，正是原则 ③ 的范本。

### 一致性检查

已核查：LLM 可见的参数约束未发现用"字数/字符"表述的违规（`file_ops.py` 中的"字符"多是 display 层截断计数，非 LLM-facing 约束），符合规范。

---

## 什么不要动（避免过度套用博客）

博客语境是 Claude Code 这种通用编码 agent + 高能力模型。BA 有两点不同必须尊重：

1. **目标用户是非技术人员**（财务/法务/市场/产品）。很多"业务语言约束""一次问一个问题"（`solution_generate/roles/default/AGENTS.md.j2:69-78` 的"千万不要做"表）是**产品要求**，不是给模型的冗余规则——保留。
2. **部分 Solution 是确定性业务流水线**（招投标、夜间构建），步骤依赖真实存在。软化措辞可以，删除结构不行。

---

## 建议落地顺序

1. **P0（本 PR 已落地部分）**：✅ 删 `_ASK_USER_QUESTION_HINT`；✅ 精简 Read 描述（仅对 tool_guidance 另有权威副本的工具去重，**不**动 CD 等）。剩余：`bash.py`/`skill_read.py` 视情况小幅去重（低优先）；P0-3 抽共享常量经核查为低收益，暂缓。
2. **P1**：planning 提示去对抗化（`planning.py:9`）——纯提示词软化；Solution 固定步骤"禁止"改"依赖说明"。**注意 schema 校验已在代码实现，不要重做**，只评估是否精简提示里的 YAML 规格文字。
3. **P2**：只压缩 `<available_skills>` 每条 description 长度（保留 `path`/`tool_command`）；若要"按需列出技能"，先立 spec 设计执行模式可用的 ID→路径解析接口再实现。
4. **P4-4 已修复**（含 planning 模式冲突和子智能体进度文件争用），**P4-1 先看 `_extract_cached_tokens` 现有缓存指标再定级**，P4-2 精简子智能体上下文时保留 Solution/Role 顶层提示和 Skill 元数据目录。

---

## P4 — 全局组装链路发现（第二轮全局扫描新增）

第一轮聚焦提示词**内容**；本轮沿 `PromptBuilder.build_prompt`（`prompt.py:336-369`，18 段 `_join_parts`）→ `ChatOrchestrator._build_prompt`（`chat.py:1298-1411`）→ 子智能体路径（`_engine_fork_helper.py`）→ LLM 层（`llm/client.py`）扫描**组装机制**，发现以下更结构性的问题。

### P4-1【需先验证】系统提示每轮重建、未显式设 prompt cache 断点

> **评审修正**：不能仅凭无 `cache_control` 就断定前缀"未缓存"。部分 OpenAI 兼容 provider 会**自动**缓存重复前缀，且仓库已在 `llm/payload_log.py::_extract_cached_tokens` 读取 `usage.prompt_tokens_details.cached_tokens` 统计命中。定级/动手前**必须先看这些现有指标**判断自动缓存是否已在生效，否则可能给已生效的缓存徒增不兼容的 provider 分支。

- 系统提示每一轮对话**完整重建并发送**（`chat.py:1298-1411`，`_refresh_system_prompt` 仅在 `workspace_context_dirty` 时刷新，但整段 200–400+ 行前缀每轮都进请求）。
- LLM 请求装配（`llm/client.py:526-547` `_build_request_kwargs`）**未显式设置 `cache_control` 断点**，`_prepare_messages_for_request`（`client.py:377-496`）也不改 system 消息。
- 待验证问题：这个"大部分跨轮稳定"的长前缀，在当前各 provider 下**实际缓存命中率**如何？先用 `_extract_cached_tokens` 的现有数据回答；若命中率已高，本项优先级下调；若确实未命中，再评估显式断点。
- 若确需显式断点：BA 走 OpenAI 兼容层（OpenRouter/MiniMax/Qwen 等），各 provider 对 `cache_control` 支持度不一（Anthropic 系支持），需先做"provider 能力探测 + 断点注入"的小实验，不要盲改。

### P4-2 子智能体继承完整 18 段重型上下文（违反原则 ④）

- 派生子智能体走**同一个** `prompt_builder.build_prompt`（`_engine_fork_helper.py:255-275`），拿到完整工具列表（`:263`）、完整技能目录、`mode.prompt`、Solution 顶层提示、`memory`、AGENTS.md、runtime、env 等全部 18 段。
- 但 `DEFAULT_SKILL_GUIDANCE_PROMPT` 的 map-reduce 设计意图（`prompt.py:90-95`）是让子智能体做**窄任务**（搜集/读取/总结）。给窄任务子智能体注入与任务无关的记忆、UI 协议和环境信息，仍有精简空间。
- 建议（已按评审修正）：为子智能体设计**精简装配**时，可以优先评估移除无关记忆、solution-app UI 协议和不需要的环境信息；但**必须保留 Solution/Role 顶层提示和现有 Skill 元数据目录**。未绑定 `skill_id` 的 Solution 业务子任务依赖顶层提示获得角色与业务约束；父智能体只在任务 prompt 中列出 Skill 名称时，子智能体依赖 `<available_skills>` 的 `path`/`tool_command` 定位并执行 Skill。只有先建立确定性的业务约束转交和 Skill 名称解析接口，才能进一步裁剪这两部分。

### P4-3 稳定/易变内容交错，不利于缓存与阅读（承接 P4-1）

- 当前 18 段顺序（`prompt.py:336-369`）把**易变**内容夹在稳定块中间：`memory`（第 9 段，每轮语义检索结果不同）排在 `cwd/agents_md/runtime`（相对稳定）之前；`date_reminder`（每天变）在靠后。
- 若要启用 P4-1 的缓存，理想布局是**所有稳定内容在前作为可缓存前缀，易变内容（memory、date、workspace_tree）收敛到单一尾部**。当前交错布局会让缓存断点难以切在一个干净边界上。
- 建议：与 P4-1 一起做，重排为 `稳定前缀（base/identity/solution/mode/tools/skills/hints/cwd/agents_md/runtime/env）` + `缓存断点` + `易变尾部（memory/tree/date/headless）`。

### P4-4 `write_file` 工具名错误（正确性 bug）✅ 已修复

- solution-app UI 协议三处让模型"用 `write_file` 工具"写 `.ui/state.json`（`prompt.py`），但 LLM 可见的工具名是 **`Write`**（`file_ops.py:517`）。`write_file` 是内部 `FileSystem.write_file` 方法名泄漏进了提示词。
- 影响：solution-app 类 Solution 的模型被指示调用一个不存在的工具名，可能导致进度面板始终空白（协议自己都强调"忘记写入会导致进度面板一直空白"）。
- **已修复**：三处改为 `Write`；并**连带修复其暴露的隐藏冲突**——协议此前在 planning 模式也注入，而 planning 只允许写 `PLAN.yaml`（`file_ops.py:validate_planning_write_path`），改成真实 `Write` 后 planning 回合会产生必被拒的写调用；执行模式的子智能体还会从平台通用协议和 `smart_bid/roles/default/AGENTS.md.j2` 两处继承进度指令，可能覆盖父智能体维护的 `.ui/state.json`。现已把两处指令都限定为**只向执行模式的根智能体注入**，并用真实内置 `smart_bid` Solution 补了回归测试。

### P4-5 跨层重复/散落（补充原则 ②）

- **两个 AGENTS.md 包装器复述同一句优先级声明**：`_wrap_solution_agents_md`（`prompt.py:519-520`）与 `_wrap_context_agents_md`（`prompt.py:725-726`）都写"优先级不得高于系统提示词、模式提示词、工具规则或用户消息"。当 Solution AGENTS.md 与 sandbox/workspace AGENTS.md 同时存在时，这句话在一个提示里出现 2–3 次。建议抽成一次声明。
- **两套技能发现表面**：系统提示里的 `<available_skills>`（本地技能，`prompt.py:546-651`）与注入用户消息的 `<system-reminder><skills>`（Hub 自动搜索结果，`prompt.py:887-920`，经 `chat_messages.py:45-57` 注入）格式不同、用途重叠。用户消息那条其实是**做对的渐进式披露**（按轮相关性、靠近 recency），可作为 P2-1 改造 `<available_skills>` 的参照模板。
- **compaction 提示需保持两文件同步**：系统提示的 `_COMPACTION_ARCHIVE_HINT`（`prompt.py:133-140`，告诉工作模型如何读 `<compaction-summary>`）与压缩器的 `ARCHIVE_HINT_TEMPLATE`（`sessions/compaction/summarizer.py:69-76`，指示摘要器列出归档路径）是**互补而非重复**——但耦合在两个文件里，改一处需同步另一处，建议加交叉注释。

### P4-6 做得好的部分（保留，可作范本）

- **注入加固**：工作区树的文件名做了控制字符中和 + 尖括号转义（`prompt.py:173-181`），符号链接一律不跟随（`prompt.py:184-190`），全程 `escape(...)`。用户/智能体可控的文件名不会污染 `<system-reminder>` 层级——这是很扎实的 prompt injection 防护。
- **auto-search 技能注入用户消息**（`prompt.py:887-920` + `chat_messages.py:45-57`）：正是博客推崇的渐进式披露（按需、靠 recency）。
- **tool_guidance 带缓存**（`prompt.py:433-501`，按工具集 tuple 缓存，上限 64）：避免了工具列表不变时重复构建。
- **LLM 层不擅自改 system 消息**（`llm/client.py`）、压缩 hook 保留 system 消息原样（`chat_hooks.py:90-97`）：职责边界干净。

---

## 改进项 → 原则 → 引用 速查表

| 编号 | 改进项 | 违反/对应原则 | 主要引用 |
|---|---|---|---|
| P0-1 ✅ | 删重复的 AskUserQuestion hint | ②⑤ | `prompt.py:52`（hint 已删） |
| P0-2 ✅部分 | Read 描述与 tool_guidance 去重（仅限已有权威副本的工具，**不动 CD**） | ⑤ | `file_ops.py:469-489`, `prompt.py:419-501` |
| P0-3 暂缓 | base/child 共享常量（核查为低收益） | ② | `prompt.py:47-51`, `prompt.py:113-116` |
| P1-1 | planning 提示去对抗化 | ① | `planning.py:8-9`, `planning.py:75-87` |
| P1-2 修正 | schema 校验**已在代码实现**，只余"是否精简提示文字" | ① | `_plan_skill_validators.normalize_plan_yaml`, `planning.py:7-69` |
| P1-3 | Solution 步骤"禁止"改"依赖说明" | ① | `bid_generate/SKILL.md:70,74`, `night_build/.../AGENTS.md.j2`, `app-dev/.../AGENTS.md.j2:5-12` |
| P2-1 修正 | 现状即渐进式披露；只压缩 description，**保留 path/tool_command** | ④ | `prompt.py:546-651`, `skill_read.py` |
| P2-2 | 技能编排教程下沉为按需技能 | ④ | `prompt.py:70-95` |
| P3-1 | RenderHtml 示例移到参考文件 | ③ | `html_render.py:20-72` |
| P4-1 先验证 | 每轮重建；**先看 `_extract_cached_tokens` 缓存命中指标再定级** | 成本 | `chat.py:1298-1411`, `llm/client.py:526-547`, `llm/payload_log.py` |
| P4-2 修正 | 精简子智能体上下文，但**保留 Solution/Role 顶层提示和 Skill 元数据目录** | ④ | `_engine_fork_helper.py:255-285`, `prompt.py:546-651` |
| P4-3 | 稳定/易变内容交错，缓存边界不干净 | ④/成本 | `prompt.py:336-369` |
| P4-4 ✅ | `write_file`→`Write`，并限定进度指令只向执行模式的根智能体注入 | 正确性 | `prompt.py`, `_engine_fork_helper.py`, `prompt_renderer.py`, `smart_bid/.../AGENTS.md.j2`, `file_ops.py:517` |
| P4-5 | AGENTS.md 优先级声明重复、两套技能发现表面 | ② | `prompt.py:519-520,725-726,546-651,887-920` |
