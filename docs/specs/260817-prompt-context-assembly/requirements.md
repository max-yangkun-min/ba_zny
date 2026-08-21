# 需求文档

## 简介

Blade Agent 当前由 `PromptBuilder` 集中拼接系统提示词。随着 Solution、Mode、工具、Skill、运行环境和项目说明不断增加，新增一段提示词需要修改中央参数表与固定拼装顺序；开发者也难以从会话历史中判断某段内容由谁生成、何时更新、是否在压缩后丢失。

更实际的问题是：system prompt 在每一次 LLM step 前整体重建（`_refresh_system_prompt`），里面混着 cwd、workspace tree、运行环境、日期、AGENTS.md 正文这些会变的内容。任何一处变化都会让 provider 的前缀缓存从头失效，而命中缓存的价格只有未命中的十分之一。

本次重构把模型输入拆成两类：

- **System Section**：稳定且必须按 system 权限生效的规则；
- **User Context**：可从文件或运行时状态重建的上下文，以带来源的独立条目写入会话历史。

系统通过声明式 `order` 排列 Section 和 Context。所有 `AGENTS.md`、`AGENTS.override.md`、`CLAUDE.md` 以及 Solution 的 `AGENTS.md.j2` 渲染结果统一走 User Context，不再进入 system prompt。

## 术语

- **System Section**：进入 system prompt 的具名片段。
- **User Context**：由平台生成、以 user role 进入模型输入的具名上下文，不是用户亲自输入的消息。历史中用 `kind: context` 条目保存。
- **Assembly**：一次请求所需的 System Section、User Context 和诊断信息的集合。
- **Projection**：把当前期望的 User Context 与模型可见历史比较，决定保留、发布还是移除。
- **Canonical Session**：Blade Agent 持久化的规范历史，保留独立 Context 条目和来源信息。
- **Provider Wire Input**：经过角色合并、工具序列修复后实际发送给模型的消息。
- **可见历史**：经过 planning folding、compaction folding 和分支过滤后，`ContextBuilder` 实际交给模型的历史。

## 关键决策

### 组装

- **D-01：System 与 Context 使用不同注册入口。** `section()` 和 `context()` 分开，避免用一个多值 channel 承载不同生命周期。
- **D-02：顺序由声明式 `order` 决定。** 数字越小越靠前；同值按 `name` 排序，禁止依赖 import 或注册顺序。
- **D-03：当前用户消息固定在本轮 Context 之后。** Contributor 不能把 Context 排到真实用户消息之后。
- **D-04：revision 由渲染后的模型可见内容决定。** `sha256(canonical_json({source, content}))`，contributor 不能提供独立的"身份"字段来影响变化检测。内容变了 revision 必须变。
- **D-05：不保留旧实现做逐字节比对。** 一种常见做法是把旧 `PromptBuilder` 留在代码里当参照物，每步重构都跑两遍、比对输出是否一字不差。这次不这么做：目标形态本来就要改变模型输入（AGENTS.md 正文要从 system prompt 移走），比对保护的是一个当轮就要丢弃的中间状态，却要求两套实现长期共存。

  改用 golden snapshot：把迁移前的 system prompt 存成快照文件，每一步迁移显式更新它，**diff 就是这一步实际改变了什么**。既保留了"每步改动可见"的价值，又不用维护第二套实现。

### 上下文生命周期

- **D-06：User Context 使用完整 snapshot。** 同 key 的新版本明确取代旧版本；内容清空时发布 `removed` snapshot，不静默返回空。
- **D-07：投影只有三个动作。** `published`（首次、变更、压缩后恢复三种情形合并）、`retained`、`removed`。三者的产出行为完全相同的情形不再拆分状态，区分理由只保留在 trace 的 `reason` 字段里。
- **D-08：只查可见历史，不查原始 JSONL。** 可见历史里没有该 key 的非空 snapshot，就发布当前值；有且 revision 相同就保留。被 compaction 折叠掉的旧值对模型已经不存在，不需要为它补发 `removed`。
- **D-09：Context 条目不构成 compaction 的 turn 边界。** turn 边界只看直接用户消息。
- **D-10：Compaction 摘要不包含 Context 正文。** 折叠范围照常覆盖 Context 条目，但摘要输入排除它们，避免旧说明以无来源的普通文本残留在摘要里和新 snapshot 打架。
- **D-11：`agent-instructions` 有整体字节上限。** 不做跨 Context 的通用预算分配器，但合并后的说明文件集合必须有一个上限，否则嵌套目录可以拼出比模型窗口还大的、且每次压缩后都会恢复的常驻内容。
- **D-12：renderer 失败不等于内容删除。** renderer 返回 `present` / `absent` / `unavailable` 三态；`unavailable` 保留上一次可见值，绝不生成 `removed`。

### 文件发现

- **D-13：所有说明文件走 User Context。** `AGENTS.override.md`、`AGENTS.md`、`CLAUDE.md` 和 `AGENTS.md.j2` 渲染正文禁止进入 system prompt。
- **D-14：Workspace 说明文件在 Session Workspace 边界内发现。** 项目根标记只从当前 cwd 向上查找到 Session Workspace 根，不探测授权根之外的路径；边界内找到标记时从项目根逐级遍历到 cwd，找不到时从 Session Workspace 根逐级遍历到 cwd，每层最多选择一个文件。
- **D-15：同目录候选顺序固定。** `AGENTS.override.md` 优先，其次 `AGENTS.md`，最后以 `CLAUDE.md` 作为 fallback。
- **D-16：所有适用文件按来源和目录顺序合并。** 不提供基于文本内容的隐式覆盖；渲染时保留文件边界和路径。
- **D-17：允许安全软链接。** 链接最终目标必须是对应授权根目录内的普通文件；越界、悬空、循环和非普通文件拒绝读取并留下诊断。

### 边界

- **D-18：子智能体一次性注入，不做投影。** 子 loop 的历史由 `build_child_llm_context()` 单独重建、且不会被 compaction 折叠（compaction 条目硬编码 `loop_name: root`），投影机制在这里没有可解决的问题。子智能体共用同一个 Registry 渲染 Context，把结果一次性拼进它的初始 user prompt。
- **D-19：Replay 不复制 Context 条目。** Replay 期间不调用模型，Context 不影响回放输出；转自主模式后由 Projector 按当前权威来源发布 baseline。
- **D-20：Canonical Session 不为 Provider 兼容而变形。** 相邻 user message 只在 Provider 请求准备阶段合并。
- **D-21：旧历史不迁移。** 升级后下一次请求写入完整 baseline，并从该点开始采用新机制。
- **D-22：user-profile 不动。** 现有用户资料 spec 要求它不写入 Session history、不参与分享、replay、rewind 和 compaction，与 durable Context 的语义直接冲突。本次保持它现有的请求级路径，不迁移、不列为候选。
- **D-23：接受老 SDK 把 Context 渲染成用户气泡。** `MessageList` 用 `kind === "compaction"` 这样的正向判断，未知 kind 落到普通消息分支。仓库禁止新增任何版本协商，因此这是明确接受的降级，不为它加兼容开关。

## 需求

### 需求 1 - 声明式系统提示词组装

**用户故事：** 作为平台开发者，我想让各领域独立注册自己的系统提示片段，以便新增或调整提示词时不再修改中央字符串拼接函数。

#### 验收标准

1. 当领域注册一个 System Section 时，系统应该要求提供唯一 `name`、有限 `order` 和文本 provider。
2. 当多个 System Section 生效时，系统应该按 `(order, name)` 进行稳定排序，并用两个换行连接非空文本。
3. 当两个 System Section 使用同一个 `name` 时，系统应该在注册阶段报错，不应该静默覆盖。
4. 当 Section provider 返回空文本时，系统应该跳过该 Section，并在诊断中记录为 `skipped`。
5. 当系统构建主智能体、子智能体、token 估算或循环内刷新提示词时，所有入口都应该使用同一个 Assembly 接口。
6. 当迁移完成后，system prompt 的内容对同一 Solution / Mode / 工具集合应该保持稳定，不再随 cwd、运行环境、日期或说明文件变化。

### 需求 2 - 轻量添加 User Context

**用户故事：** 作为功能开发者，我想用一次注册和一个 renderer 添加新的用户上下文，以便不用同时修改 Chat、History、Compaction、Provider 和 UI。

#### 验收标准

1. 当领域注册一个 User Context 时，系统应该只要求唯一 `name`、有限 `order` 和异步 renderer。
2. 当 renderer 返回 `present(value)` 时，框架应该从渲染后的内容和来源自动计算 revision，并处理持久化、去重、变更检测和 compaction 后恢复。
3. 当 renderer 返回 `absent` 时，框架应该按删除处理；当返回 `unavailable` 时，框架应该保留上一次可见值并记录错误，不生成 `removed`。
4. 当多个 Context 在同一步需要发布时，系统应该按 `(order, name)` 排列。
5. 当 Context order 调整时，开发者应该只修改该 Contribution 的注册值，不需要修改中央消息列表。
6. 当两个 Context 使用同一个 `name` 时，系统应该在注册阶段报错。
7. 当 renderer 返回的内容变化但来源标识不变时，系统仍应该判定为变更并发布新 snapshot。

### 需求 3 - 固定本轮输入顺序

**用户故事：** 作为智能体使用者，我想让当前用户要求始终位于本轮背景信息之后，以便模型先读背景，再处理我刚发送的要求。

#### 验收标准

1. 当一轮对话开始时，系统应该在同一个原子操作里先投影并落库本轮 Context，再落库直接用户消息，使历史顺序为 `agent-instructions`、`skill-catalog`、`runtime-context`、当前用户消息。
2. 当只有部分 Context 发生变化时，系统应该只写入发生变化或需要恢复的 Context。
3. 当 Context 未变化且仍然可见时，系统不应该为了重新排序而重复发布旧 Context。
4. 当工具调用后的后续 step 需要更新 Context 时，新条目应该追加在已闭合的 tool result 之后，不得插入 assistant tool_call 与对应 tool result 之间。
5. 当 Provider 不允许连续 user role 时，Provider adapter 可以合并这些消息，但 Canonical Session 中仍应该保留独立条目和原顺序。

### 需求 4 - 统一说明文件发现

**用户故事：** 作为使用现有编码智能体规范的开发者，我想让 Blade Agent 自动读取 AGENTS.md 和 CLAUDE.md，以便同一套项目说明可以在不同工具中使用。

#### 验收标准

1. 当 Session Home 存在适用说明文件时，系统应该把它作为 `home` 来源加入说明文件集合。
2. 当 Session 绑定 Solution/Role 时，系统应该从 Session Solution 快照取得当前角色的 `AGENTS.md.j2` 模板，渲染后加入说明文件集合。
3. 当 Workspace 所在项目能通过 `.git` 等既定项目根标记确定根目录时，系统应该只在 Session Workspace 边界内向上查找标记，并从边界内找到的项目根目录到当前 cwd 逐级检查说明文件，不探测 Session Workspace 之外的路径。
4. 当 Session Workspace 边界内找不到项目根标记时，系统应该以 Session Workspace 根为起点逐级检查到当前 cwd；不应该退化为只检查 cwd，否则会静默忽略仍位于授权根内的 `Workspace/AGENTS.md`，让用户看到自己的说明文件不起作用却没有报错。
5. 当同一目录同时存在多个候选文件时，系统应该只选择第一个存在的候选：`AGENTS.override.md`、`AGENTS.md`、`CLAUDE.md`。
6. 当不同目录或不同来源各自选出说明文件时，系统应该按 Home、Solution、Role、项目根到 cwd 的顺序合并全部文件，不通过后一个文件删除前一个文件。
7. 当两个发现路径解析到同一个普通文件时，系统应该去重读取，并在诊断中保留所有发现路径。
8. 当说明文件读取或渲染成功时，模型可见内容应该保留每个文件的作用域、模型可见路径和文件边界。
9. 当合并后的说明内容超过整体上限时，系统应该按来源顺序保留前面的文件、截断后面的内容，并在模型可见内容和诊断中同时标明发生了截断。

### 需求 5 - 软链接和文件边界

**用户故事：** 作为部署管理员，我想兼容仓库中常见的说明文件软链接，同时防止项目通过软链接读取授权目录外的文件。

#### 验收标准

1. 当说明文件是指向同一授权根目录内普通文件的软链接时，系统应该允许读取。
2. 当 Workspace 说明文件的链接目标位于 Workspace 之外时，系统应该拒绝读取，并在诊断中记录发现路径、解析目标和拒绝原因。
3. 当 Home 说明文件的链接目标位于 Session runtime home 之外时，系统应该拒绝读取。
4. 当 Solution/Role 说明文件的链接目标位于 Session Solution 快照之外时，系统应该拒绝读取。
5. 当链接悬空、循环或指向目录、设备等非普通文件时，系统应该忽略该候选并记录诊断，不应该阻断整个聊天请求。
6. 当文件在校验和读取之间被替换为越界链接时，读取实现应该避免跟随替换后的链接。

### 需求 6 - 所有说明文件通过 User Context 注入

**用户故事：** 作为平台维护者，我想把所有 AGENTS.md 类内容移出 system prompt，以便 system prompt 更短、更稳定，也能在历史中查看说明内容何时生效。

#### 验收标准

1. 当组装 system prompt 时，系统不应该包含任何 `AGENTS.override.md`、`AGENTS.md`、`CLAUDE.md` 或 `AGENTS.md.j2` 渲染正文。
2. 当说明文件集合非空时，系统应该生成 `source.kind = agent-instructions` 的独立 user-role Context。
3. 当说明文件集合为空且可见历史中没有该 Context 时，系统不应该生成空消息。
4. 当可见历史中有非空说明 Context、当前集合变为空时，系统应该生成明确的 `removed` snapshot，通知模型旧说明不再适用。
5. 当 Solution/Role 有不可降级的平台安全或权限规则时，这些规则不得只存在于 `AGENTS.md.j2`；它们应该迁移到具名 System Section 或确定性平台 enforcement。
6. 当普通聊天 UI 展示说明 Context 时，系统应该使用"项目说明"等业务语言，不把它显示成用户亲自发送的气泡。

### 需求 7 - Context 生命周期和压缩恢复

**用户故事：** 作为长会话用户，我想让项目说明、技能目录和运行环境在对话压缩后仍然有效，以便模型不会突然忘记当前规则和能力。

#### 验收标准

1. 当同 key、同 revision 的 Context 仍在可见历史中时，系统应该返回 `retained`，不追加新历史条目。
2. 当同 key 的完整值改变，或旧值因 compaction 不再位于可见历史中时，系统应该追加 `published` snapshot，并在 trace 中记录具体原因。
3. 当可见历史中的非空 Context 当前值变为空时，系统应该追加 `removed` snapshot；后续请求不得继续把旧值视为当前值。
4. 当 compaction 选择切点时，系统应该只把直接用户消息当作 turn 边界，Context 条目不得增加 turn 计数。
5. 当 compaction 生成摘要时，摘要输入不应该包含 Context 条目正文。
6. 当发生 rewind 时，Context renderer 应该读取 rewind 后当前权威文件系统；如果 Workspace checkpoint 恢复了文件，系统自然使用恢复后的文件。

### 需求 8 - 规范历史与 Provider 兼容

**用户故事：** 作为模型兼容层开发者，我想让 Provider 限制只影响最终序列化，以便会话历史仍然保留每条消息的真实来源。

#### 验收标准

1. 当 Context 注入时，Canonical Session 应该保存独立的 `kind: context` 条目，并在条目中保存结构化 source。
2. 当构建 LLM message 时，内部 source 和诊断 metadata 不应该泄漏到 Provider 不认识的消息字段。
3. 当 Provider 需要严格角色交替时，系统应该在唯一一处请求准备层合并相邻 user message，不在两层重复合并。
4. 当发生合并、工具序列修复或消息丢弃时，系统应该记录每项 repair 及其关联条目 ID。
5. 当从 Canonical Session 重建历史时，系统应该得到与首次实际请求语义一致的 Context 顺序和内容。

### 需求 9 - 透明与可观察

**用户故事：** 作为研发人员，我想查看每次模型调用的组装来源和最终输入，以便快速判断提示词、Context、压缩或 Provider 兼容哪里出了问题。

#### 验收标准

1. 当 Assembly 完成时，系统应该记录每个 System Section 和 Context 的 `name`、`order`、状态、字符数和来源，不要求把正文写进普通业务日志。
2. 当 Context Projector 运行时，系统应该记录 `published`、`retained` 或 `removed`，以及 revision、原因和关联条目 ID。
3. 当开发者查看 Canonical Session 时，系统应该能区分直接用户消息与 `agent-instructions`、`skill-catalog`、`runtime-context` 等 Context。
4. 当需要查看 Provider 实际输入时，系统应该复用现有 payload capture 通道，并在其中带上 Assembly 与 repair 信息，不新建第二套 Provider 输入视图。
5. 当普通用户查看聊天页时，Context 应该以折叠的业务卡片显示；技术字段只出现在内部 Debug 页面。
6. 当通过 WebSocket 流式观察和 REST 历史加载同一会话时，两条通道应该生成相同的 Context 卡片和顺序。
7. 当第三方 SDK 渲染聊天时，Context 判定 schema 和通用展示能力应该先进入共享 SDK。

### 需求 10 - 旧 Session 与多入口

**用户故事：** 作为升级现有部署的管理员，我想让旧会话在不重写历史的情况下开始使用新机制，以便升级镜像即可生效。

#### 验收标准

1. 当升级前创建的 Session 在升级后第一次继续对话时，系统不应该改写任何旧 JSONL 条目。
2. 当旧 Session 的可见历史中没有结构化 baseline Context 时，系统应该在下一次请求前注入当前完整 baseline。
3. 当旧历史中曾把 AGENTS.md 正文放入 system prompt 或真实用户消息时，系统不需要反向解析或删除旧内容。
4. 当创建子智能体时，系统应该使用同一 Registry 渲染 Context，并把结果一次性拼进子智能体的初始 user prompt，不建立独立的投影生命周期。
5. 当执行 replay 时，系统不应该复制或重新渲染 Context 条目；转入自主模式后的第一次请求由 Projector 发布当前 baseline。
6. 当 token 估算、系统提示刷新、主聊天或子智能体请求模型时，各入口应该消费同一种 Assembly 结果，不得各自维护顺序表。

### 需求 11 - 非目标

**用户故事：** 作为维护者，我想清楚第一版不做什么，以便重构不膨胀成新的通用插件平台。

#### 验收标准

1. 第一版不应该引入通用文件资源 YAML、动态插件卸载、Scope waterfall 或完整 `surface.nodes` Session 重写。
2. 第一版不应该把 Tool Registry 并入 Prompt Registry；Prompt 只能读取最终可见工具集合生成指导。
3. 第一版不应该增加 Context 依赖图、增量 patch、跨 Context token 分配器或可配置 compaction policy。
4. 第一版不应该为了统一抽象而替换现有 `SkillMeta`、`Solution`、`SolutionRef` 和 Session 快照模型。
5. 第一版不应该修改 `/api/version`、SDK/Server 版本校验或其他与提示词组装无关的协议。
6. 第一版不应该迁移 user-profile，也不应该新建 Provider Wire Input 的独立调试栈。
