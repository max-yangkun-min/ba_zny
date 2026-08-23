# 技术设计

## 1. 目标

本设计重写 Blade Agent 的模型输入组装，但不重写 Agent Loop、History Store、Tool Registry 或 Solution/Skill 快照体系。

最终模型输入由以下部分组成：

```text
System Prompt      = ordered System Sections
Canonical History  = 既有可见历史 + ordered published/removed User Contexts + current direct User Message
Provider Wire Input = provider compatibility adapter(Canonical messages)
```

四条边界贯穿全部实现：

1. System Section 只放稳定且必须按 system 权限生效的规则。
2. 所有 AGENTS.md 类正文都作为 sourced user context 持久化。
3. Context 生命周期只读取折叠后的可见历史，不搜索消息文本，也不查原始 JSONL。
4. Provider 兼容只改变 Wire Input，不改写 Canonical Session。

除了"新增提示词不用改中央拼接函数"这个直接目标外，重构还解决一个当前的实际损耗：`_refresh_system_prompt()` 在每次 LLM step 前整体重建 system prompt，而里面混着 cwd、workspace tree、运行环境、日期和 sandbox AGENTS.md 正文。任何一处变化都让 provider 前缀缓存从头失效。把这些内容移到历史尾部的 Context 之后，system prompt 对同一 Solution/Mode/工具集合保持逐字稳定。

## 2. 架构概览

```mermaid
flowchart TD
  subgraph S1["① 组装：算出这次该给模型什么"]
    AC["AssembleContext<br/>一次请求的只读输入<br/>（Mode、工具、Skill、cwd…）"]
    REG["PromptRegistry<br/>各领域启动时注册的片段"]
    ASM["PromptAssembler<br/>组装器（干活的对象）"]
    OUT["AssembledPrompt<br/>组装结果（产物）：<br/>system 文本 + 期望的 Context 列表"]
    AC --> ASM
    REG --> ASM
    ASM --> OUT
  end

  subgraph S2["② 投影：和历史比对，决定要写什么"]
    HIST[("模型可见历史<br/>ContextBuilder")]
    PROJ["ContextProjector"]
    ACT["published / retained / removed"]
    OUT --> PROJ
    HIST --> PROJ
    PROJ --> ACT
  end

  subgraph S3["③ 落库并发送"]
    WRITE["按 order 追加 kind:context 条目<br/>再追加当前用户消息"]
    CANON[("Canonical History<br/>我们自己的规范历史")]
    ADAPT["Provider 兼容层<br/>合并相邻 user、修工具序列"]
    WIRE["实际发给模型的消息"]
    ACT --> WRITE --> CANON --> ADAPT --> WIRE
    OUT -. system 文本 .-> ADAPT
  end
```

命名上容易混的两个：**`PromptAssembler`** 是组装器（做事的对象），**`AssembledPrompt`** 是它这一次组装出来的结果（数据）。同理 `ContextProjector` 是投影器，产出的是 `ProjectedContext`。

图里三段的分工：① 只回答"内容应该是什么"，不碰历史；② 只回答"这些内容和历史比，要不要写、写什么"，不碰 Provider；③ 只负责按顺序落库和适配 Provider 的格式要求，不改内容。

Prompt Registry 不是插件容器。它只保存应用启动时注册好的 contributor。Solution、Mode、Tool、Skill 继续沿用当前领域模型；对应领域新增一个 `prompt_contribution.py`，把自己的内容注册进 Registry。

## 3. 推荐文件树

```text
host/src/blade_agent/host/
├── workspace_context.py         # WorkspaceRuntimeContext；从 chat_types 拆出以断开循环依赖
│
├── prompting/
│   ├── types.py                  # AssembleContext / SystemSection / ContextContribution / trace
│   ├── registry.py               # section() / context() / freeze / (order, name) 排序
│   ├── assembler.py              # 渲染 system prompt + 期望 Context 列表
│   ├── context_projector.py      # 一次读取可见历史 + published / retained / removed 状态机
│   ├── diagnostics.py
│   ├── bootstrap.py              # 只调用各领域的 register 函数
│   └── builtin/
│       ├── platform.py           # 平台、身份、归档等稳定 System Section
│       ├── workspace.py          # cwd / workspace tree 的 Context 格式化
│       ├── runtime.py            # runtime-context contributor
│       └── headless.py           # headless 输出约束
│
├── instructions/
│   ├── types.py
│   ├── discovery.py              # Codex 风格逐级发现
│   ├── reader.py                 # 授权根 + 安全软链接读取
│   ├── renderer.py               # <agent_instructions> 渲染 + 整体上限
│   └── prompt_contribution.py
│
├── tool_host/prompt_contribution.py
├── skills/prompt_contribution.py
├── solutions/prompt_contribution.py
├── sessions/
│   ├── context.py                # ContextBuilder：新增 context kind
│   └── modes/prompt_contribution.py
├── orchestrator/
│   ├── chat.py                   # 主聊天装配与每 step 刷新
│   ├── chat_hooks.py             # 工具闭合后的 Context 重投影
│   ├── open_step.py              # 原子开步：投影 → 落 Context → 落 user
│   └── prompt.py                 # 兼容调用门面；归一化旧参数并委托 Registry / Assembler
├── projections/
│   ├── types.py                  # TurnKind.CONTEXT 与 Context projection 字段
│   ├── _context.py               # 实时事件和历史条目的同构 projection
│   ├── _history_dispatch.py
│   └── builder.py
└── llm/
    ├── messages.py               # Provider 请求准备入口
    ├── repair.py                 # 相邻 user / tool 序列修复
    └── payload_log.py            # Assembly + repair decision_trace

web/packages/agent-client/src/schemas/context.ts
web/packages/agent-client/src/shared/projection/context.ts
web/packages/agent-react/src/components/ContextCard.tsx
web/apps/web/src/agent/components/chat/ContextCard.tsx
web/apps/web/src/pages/DebugLogPage.tsx      # 内部 Debug，不进 SDK
```

没有独立的 `prompting/context_visibility.py` 或 `sessions/context_sources.py`：`ContextProjector.project()` 直接调用一次 `ContextBuilder.build_llm_context_entries()`，并在同一处完成最新可见 Context 查询和状态判定。这与 D-08 的“一次可见历史查询”一致，也避免再维护一层只转发数据的抽象。

Context 的 schema 与状态判定进入 `agent-client`；`agent-react` 和内置 Web 各自实现样式，但使用同一判定函数。`/debug/:sessionId` 的 REST client、schema 和视图留在 `web/apps/web/src/`。

## 4. 核心类型

### 4.1 AssembleContext

`AssembleContext` 替代 `PromptBuilder.build_prompt()` 的长参数表。它是一次组装的只读输入，包含已经解析好的领域对象，不负责自行查询全局状态。

```python
@dataclass(frozen=True, slots=True)
class AssembleContext:
    # 身份与路由
    session_id: str
    user_id: str | None
    loop_name: str
    is_child_agent: bool
    mode: ModeSpec
    solution: Solution | None
    biz_role_id: str | None
    template: SessionTemplate | None       # 仅存量 ship_attack 会话仍用到

    # 能力
    base_prompt: str | None                # root / child 用不同的平台基座
    tools: tuple[ToolSpec, ...]
    skills: tuple[SkillMeta, ...]
    session_skill_root: Path | None
    session_skill_display_root: str | PurePosixPath | None
    child_skill_layer: str | None          # fork 时按当前 Skill 算出的附加层
    compaction_enabled: bool
    headless: bool
    output_schema: dict[str, Any] | None

    # 运行环境
    workspace: WorkspaceRuntimeContext
    workspace_tree: str | None             # runtime-context 的一次性目录树输入
    sandbox_ports: tuple[PortMapping, ...]
    network_env: NetworkEnv
    services: tuple[ServiceInfo, ...]
    env_keys: tuple[str, ...]
    user_profile: str | None               # 请求级，不入历史
    current_date: date
```

**这张表的唯一判据是：每个 Section / Context 的 renderer 必须只从 `AssembleContext` 派生自己的文本，不接受调用方预渲染好的字符串。** 否则 registry 只是个排序器，新增提示词照样要改中央参数表——重构就白做了。实现完成后 `sandbox_agents_md` 已迁为 `instruction_inline_sources` 并从此类型删除；`workspace_tree` 仍作为 runtime-context 的渲染输入保留。

不进 `AssembleContext` 的两类：

- **应用级配置**（`agent_name`、`agent_identity`）由领域 registrar 在构建 Registry 时闭包捕获，不随请求变化；
- **每轮重新召回、不去重的内容**（memory、auto-search 提醒）继续走现有 `user_message_injections` 路径拼进当前用户消息，明确不属于本次 Context 体系。

`template` 必须保留：`PromptBuilder` 目前仍接受并渲染 `SessionTemplate.prompt`，虽然唯一注册项 `ship_attack` 的 prompt 为空，遗漏它会让存量会话的提示词静默消失。

Registry 在应用 composition 时构建一次并 `freeze()`，**不是每次 `build_prompt()` 重建**。每请求重建会让"注册"退化成一次性拼装，重复 name 校验和 freeze 也就失去意义。

`user_profile` 留在字段表里，但只喂给 System Section renderer，不注册成 Context：它按现有 spec 不得写入 Session history，继续随每次请求刷新 system prompt。

### 4.2 SystemSection

```python
@dataclass(frozen=True, slots=True)
class SystemSection:
    name: str
    order: int
    render: SystemRenderer          # AssembleContext -> str | None
```

`order` 必须是有限整数，`name` 全局唯一。

### 4.3 ContextContribution

```python
@dataclass(frozen=True, slots=True)
class ContextContribution:
    name: str
    order: int
    render: AsyncContextRenderer    # AssembleContext -> ContextResult
```

renderer 只返回当前完整期望值，不处理历史：

```python
@dataclass(frozen=True, slots=True)
class ContextValue:
    content: MessageContent         # 模型可见内容
    source: ContextSource           # 生产者和语义类型
    display: ContextDisplay         # UI 标题、摘要、可安全展示的来源明细

ContextResult = (
    Present(value: ContextValue)    # 当前有内容
    | Absent()                      # 当前确实没有内容 -> 可能触发 removed
    | Unavailable(error_code: str)  # 读取或渲染失败 -> 保留上一次可见值
)
```

三态是必须的：读文件失败、Jinja 渲染异常、沙盒暂时不可达都是常见情况，如果它们和"用户删掉了 AGENTS.md"共用一个空返回值，一次瞬时错误就会给模型发一条"项目说明已失效"的墓碑。`Unavailable` 只写诊断，不改变模型看到的内容。

第一版内置 Context：

```text
100  agent-instructions
200  skill-catalog
300  runtime-context
```

真实用户消息不注册 order，固定排在本轮 Context 之后。

### 4.4 ContextSource 与 revision

持久化条目使用通用 envelope，领域字段放在 `data`：

```python
@dataclass(frozen=True, slots=True)
class ContextSource:
    kind: str      # 谁产生内容：agent-instructions / skill-catalog / runtime-context
    form: str      # 内容语义：instructions / catalog / snapshot
    key: str       # 同一生命周期流的稳定身份
    version: int = 1
    data: dict[str, JsonValue] = field(default_factory=dict)
```

revision 由框架计算，**基于渲染后的模型可见内容**：

```text
revision = sha256(canonical_json({source.kind, source.form, source.key, source.version, content}))
```

不给 contributor 提供独立的"语义身份"字段。语义身份看似能避免包装文案变化引起的重发，但它引入一个静默失败模式：内容变了而身份没变时，投影返回 `retained`，模型永远收不到新内容——这正是本次重构要消灭的那类问题。代价是 `<system-reminder>` 之类的包装文案一旦调整会触发一次重发，这在部署时只发生一次，可以接受。

对应地，包装文案里不得放每轮都变的东西（时间戳、随机 ID）；这类内容要么进 `content` 的实际字段并接受重发，要么根本不该放在 durable Context 里。

`revision`、`reason`、`supersedes` 属于投影结果，不由 contributor 手写。

### 4.5 ProjectedContext

```python
ContextAction = Literal["published", "retained", "removed"]

@dataclass(frozen=True, slots=True)
class ProjectedContext:
    name: str
    order: int
    action: ContextAction
    reason: str                     # initial / changed / rehydrated —— 仅用于 trace
    revision: str
    message: dict[str, Any] | None
    visible_entry_id: str | None
    supersedes_entry_id: str | None
```

只有三个动作。首次发布、内容变更、压缩后恢复的产出行为完全相同（写一条完整 snapshot），把它们拆成三个 action 只会逼投影层去回答"这个 key 历史上发布过没有"——而这个问题只靠可见历史回答不了，需要额外扫原始 JSONL 和分支祖先链。合并成 `published` 后，投影只需要一次可见历史查询。区分信息保留在 `reason` 里，供 trace 使用。

## 5. PromptRegistry 与排序

```python
registry.section(name=..., order=..., render=...)
registry.context(name=..., order=..., render=...)
```

约束：

- Section 与 Context 各自拥有独立 name 空间；
- 同空间重复 name 立即报错；
- `order` 为有限整数；
- Registry 在 composition 完成后冻结；
- 排序键固定为 `(order, name)`；
- 相同 order 允许存在，诊断可以提示，但运行结果不依赖注册顺序。

目标状态的 System Section（间隔 100 编号，具体值在实现时按最终清单确定）：

```text
platform:base
agent:identity
solution:role-system        # 只保留不属于 AGENTS.md 正文的短身份/边界
mode:current
tools:guidance
skills:workflow             # 稳定的 Skill 使用原则，不含动态 catalog
compaction:archive-guidance
headless:contract
solution:app-ui
child-agent:skill-layer     # 收编 _engine_fork_helper.py 末尾的额外拼接
```

迁出 system prompt 的内容：cwd、workspace tree、runtime 环境、env keys、日期、全部 AGENTS.md 类正文、动态 Skill catalog。

本设计不维护一张"迁移前 `_join_parts()` 物理顺序"的编号对照表。目标形态本来就要改变模型输入，把旧顺序逐项编号只为服务逐字对拍，而对拍保护的是一个当轮就要丢弃的中间状态（见 §14）。

## 6. 写入契约

这是整个设计里最容易做错的地方，单列一节。

### 6.1 现状约束

`ChatOrchestrator` 在调用 `agent_loop()` **之前**就把直接用户消息落库；`agent_loop()` 内部的 request hook 是在 in-memory conversation 已经从持久化历史初始化之后才运行的。如果把 Context 投影放进 request hook，写出来的顺序会是 `USER → CONTEXT`，而不是要求的 `CONTEXT → USER`。两条都是 user role，顺序颠倒不是排版问题：平台生成的背景会比用户的真实请求更靠近末尾。

### 6.2 原子开步

在 `agent_loop()` 之上定义一个原子操作，由 `ChatOrchestrator` 在落库用户消息的同一处执行：

```text
open_step(assemble_context, direct_user_message | None):
  1. assemble()          -> system prompt + 期望 Context 列表
  2. project()           -> published / retained / removed
  3. append 每条 published/removed 的 kind:context 条目（按 order）
  4. append 直接用户消息（若本轮有）
  5. 用结果 tip 构建初始 conversation
```

`request.message is None` 的续跑路径（fork continuation、compaction 重试后继续）走同一操作，只是跳过第 4 步。

### 6.3 后续 step

同一用户 turn 内的工具可能修改 AGENTS.md、cwd、Skill 可见性或运行环境，所以每次 LLM step 前都要重新投影。后续 step 的投影走 loop 内的 request hook，它只能在已闭合的 tool result 之后追加条目，不得插进 assistant tool_call 与对应 tool result 之间。

首次 turn 的 Canonical 顺序：

```yaml
- context: agent-instructions   # order 100
- context: skill-catalog        # order 200
- context: runtime-context      # order 300
- user: 用户当前要求             # 固定最后
```

## 7. Context Projector

### 7.1 可见性查询

Projector 只查一次可见历史：

```python
ContextBuilder.build_llm_context_entries(branch_tip=...)
```

从结果中找 `kind == "context"` 且 `source.key` 匹配的最新条目。原始 JSONL 里存在但不在这个列表中的 Context 视为已被 compaction 隐藏——**这正是希望的语义**，因为模型也看不到它。

需要扩展：

```text
LLM_CONTEXT_KINDS += {"context"}
```

`ContextBuilder._entries_to_messages()` 把 Context 条目的 `message` 转成 user message，并打上内部标记 `_context: true`（与已有的 `_display_content` / `_runtime_content` / `_image_part_indices` 同一模式）。source 只留在条目 metadata，不发给 Provider。

`build_llm_context_entries()` 末尾的 `_root_context_entries()` 只保留 root loop，这对本设计是正确的——子智能体不走投影（§10）。

### 7.2 决策表

| 可见历史中的最新同 key 条目 | 当前 renderer 返回 | 动作 | reason |
|---|---|---|---|
| 无 | `Absent` | 不写入 | — |
| 无 | `Present` | `published` | `initial`（该 key 从未出现过）或 `rehydrated`（本 session 缓存里见过） |
| 非空、revision 相同 | `Present` 同值 | `retained` | — |
| 非空、revision 不同 | `Present` | `published` | `changed` |
| 非空 | `Absent` | `removed` | — |
| `removed` 墓碑 | `Absent` | `retained` | — |
| 任意 | `Unavailable` | `retained` | 记录 error_code |

`reason` 里 `initial` 与 `rehydrated` 的区分用 Projector 的 session 级内存缓存判断，纯粹为了 trace 好读；缓存丢失只会让 reason 退化成 `initial`，不影响模型输入。

`removed` 消息使用统一模板，明确同 key 旧 snapshot 不再适用。`published` 消息也包含统一前言，说明它取代早期同 key snapshot。

### 7.3 持久化条目

```yaml
kind: context
loop_name: root
source:
  kind: agent-instructions
  form: instructions
  key: baseline
  version: 1
message:
  role: user
  content: |
    Current agent instructions. This snapshot supersedes earlier snapshots with the same context key.
    ...
data:
  contribution_name: agent-instructions
  order: 100
  revision: sha256:...
  action: published
  reason: changed
  supersedes_entry_id: ctx-7
  display:
    title: 项目说明
    sources: [...]
```

`source` 用于结构化识别，`data` 用于投影、UI 和诊断。二者都属于内部历史条目，不进入 OpenAI message。

## 8. Instruction 发现与读取

### 8.1 来源顺序

```text
1. Session Home
2. Session Solution package（若有独立顶层模板）
3. 当前 BizRole
4. Workspace 项目根目录到当前 cwd
```

Solution/Role 使用 Session snapshot，不能回读可变的 Hub 或 builtin 源目录。现有 `Session Solution snapshot`、`session setup snapshot.prompt_source` 和 `compiled_template` 继续作为权威来源。

### 8.2 Workspace 的 Codex 对齐规则

项目根目录：

- 从当前 cwd 向上查找配置的项目根标记；第一版默认 `.git`；查找到 Session Workspace 根即停止，不探测授权根之外的路径；
- 找到后只遍历项目根到 cwd；
- 边界内未找到时以 Session Workspace 根为起点逐级遍历到 cwd；
- 不越过 Session Workspace 根目录，即使 `.git` 位于授权 Workspace 外也不读取外部说明文件。不能回退成只检查 cwd，否则会静默忽略授权根内的 `Workspace/AGENTS.md`，用户只会看到说明没有生效而没有任何报错。

每个目录最多选择一个候选：`AGENTS.override.md` → `AGENTS.md` → `CLAUDE.md`。这是文件选择，不是内容覆盖；不同目录选出的文件全部合并。

### 8.3 软链接

Codex CLI 允许软链接；Blade Agent 在 Server 中运行，必须增加授权根边界：

```text
发现路径 -> lstat -> 解析最终目标 -> 验证目标位于授权根 -> 打开普通文件
```

为了避免检查后的替换攻击，reader 应使用目录 fd 逐级打开，或使用 runtime filesystem 提供的等价 no-follow 能力。软链接本身允许，但最终打开时必须确认：canonical target 在授权根内、目标为普通文件、没有悬空或循环、读取期间不跟随后来替换的越界链接。

| 来源 | 授权根 |
|---|---|
| Home | Session runtime home |
| Solution/Role | Session Solution snapshot |
| Workspace | Session Workspace |

`host/tool_host/` 的 IO 分层规则不受影响；Instruction reader 放在 `host/instructions/`，读取沙盒内文件通过 runtime filesystem。

### 8.4 整体上限

现有 Workspace 单文件 64 KiB 防护继续保留，其他来源至少采用同等规则。除此之外，**合并后的 `agent-instructions` 有一个整体字节上限**。

不做通用 Context 预算分配器，但这一条上限不能省。`agent-instructions` 是常驻内容：它每次压缩后都会被重新发布，压缩因此无法减少它占的窗口；如果嵌套目录拼出的说明比模型窗口还大，compaction 和强制重试都救不回来，会话直接卡死。上限按来源顺序保留前面的文件、截断后面的内容，并在模型可见内容和诊断中同时标明。

### 8.5 渲染格式

```xml
<agent_instructions>
  <instruction_file scope="home" path="/runtime/home/.agents/AGENTS.md">
  ...
  </instruction_file>

  <instruction_file scope="solution-role" path="/runtime/solution/roles/legal/AGENTS.md.j2">
  ...rendered content...
  </instruction_file>

  <instruction_file scope="workspace" path="/workspace/contracts/CLAUDE.md">
  ...
  </instruction_file>
</agent_instructions>
```

路径使用模型真正能读取的 agent-visible path。Solution 的 `.j2` 模板渲染后进入 Context，但保留模板来源路径用于诊断。文件名和路径要做转义，避免伪造 XML 结构。

## 9. 内置 Context

### 9.1 agent-instructions，order 100

全部适用说明文件。source `{kind: agent-instructions, form: instructions, key: baseline}`。

### 9.2 skill-catalog，order 200

当前 loop 真正可见的 Skill 摘要、路径和工具入口。继续复用 `SkillMeta` 和 Session Skill snapshot，不新增 Resource 基类。source `{kind: skill-catalog, form: catalog, key: available-skills}`。

因为 revision 基于渲染后内容（§4.4），Skill 换路径、MCP manifest 改 `tool_command`、resync 后可见性变化都会自动触发重发，不需要单独维护一张"哪些字段算身份"的清单。

`DEFAULT_SKILL_GUIDANCE_PROMPT` 中稳定的 Skill 使用原则留在 System Section；动态 `<available_skills>` 移到 Context。

### 9.3 runtime-context，order 300

合并当前动态运行事实：cwd / workspace 模型可见路径、runtime home、网络直连状态与联网检索工具、services、环境变量名称、当前日期、必要的 workspace tree。source `{kind: runtime-context, form: snapshot, key: session-runtime}`。

运行事实直接来自 Server provider，不先写成 YAML 文件。

**沙盒端口不进 runtime-context。** 它在迁移前只是 Solution 模板的 Jinja 变量，从来没有作为独立提示词块出现过。把它做成结构化块等于给所有会话的模型新增它以前看不到的信息，那是产品决策不是重构。端口继续只通过 Solution 模板变量提供；想让模型直接看到端口，单独开 PR 评估。

注意：`runtime-context` 里不要放会每轮无意义变化的值。当前日期按天取整而不是时间戳，否则每次请求都会触发一次重发。

## 10. 子智能体

子智能体不建立独立的 Context 投影生命周期。

理由是子 loop 的历史模型和 root 不同：`build_child_llm_context()` 用 `parent snapshot + initial user prompt + child entries` 重建，而 `build_llm_context_entries()` 末尾会过滤掉全部非 root 条目；compaction 条目硬编码 `loop_name: "root"`，子 loop 不会被压缩。也就是说，投影机制在子智能体这里没有可解决的问题，硬套过去反而要新增 loop 感知的可见性 API、给三个 key 加 loop 前缀防碰撞、还要处理暂停恢复时 Context 相对 `initial_user_prompt` 的位置。

做法：

- 子智能体共用同一个 Registry 和同一个 `assemble()`，按自己的 `AssembleContext`（自己的 cwd、工具、可见 Skill）渲染 System Section 和 Context；
- 渲染出的 Context 按 order 一次性拼进 `_engine_fork_helper.py` 已有的 `user_prompt_parts`，排在 `# 你的任务` 之前；
- 不写 `kind: context` 条目，不做去重、不做恢复；
- 暂停恢复（`fork_resume.py`）沿用同一条拼接，顺序天然与首次一致。

如果将来子 loop 需要压缩，再回来把投影扩展到 loop 维度。

## 11. History、Compaction、Rewind 与 Replay

### 11.1 ContextBuilder

新增 `context` kind 后：LLM context 包含它；UI 投影能识别它；compaction cut 可以折叠它；source metadata 不进入 Provider message。

### 11.2 Compaction

两处必须改，否则 Context 会静默破坏压缩：

**turn 边界。** `find_cut_point()` 目前把每条 `role == "user"` 的 message 当作一个 turn 的开始。三条 baseline Context 加一条真实用户消息会被算成四个 turn，`target_kept_budget` 于是按错误的粒度切分历史。改为只有直接用户消息构成边界——利用 §7.1 打的 `_context: true` 标记过滤。

**摘要输入。** 折叠范围照常覆盖 Context 条目（它们会从可见历史消失，下一次 pre-request 由 Projector 恢复），但摘要生成时排除它们。否则旧 AGENTS.md 正文会以无来源的普通文本留在摘要里：新 snapshot 无法结构化取代它，模型同时看到旧规则和新规则。

另外要注意 `tokens_after` 的语义：压缩掉的 Context 会在下一次请求前恢复，所以压缩上报的节省量会略高于实际。第一版接受这个偏差，但强制重试路径（`chat_retry.py`）必须知道 baseline 是不可压缩的常驻开销——这正是 §8.4 整体上限存在的原因。

### 11.3 Rewind

Rewind 选择新的 branch tip 后，Projector 根据该分支的可见历史和当前权威文件系统重新判断。`ContextBuilder` 已经接受 `branch_tip`，不需要额外机制。Prompt 系统不维护单独的文件历史。

### 11.4 Replay

Replay 把源会话的条目复制进一个新会话并向前端 emit 事件，期间不调用模型。因此：

- **不复制 `kind: context` 条目**，`replay.py` 的复制集合保持不变；
- 转入自主模式后的第一次真实请求，Projector 看到可见历史里没有 Context，按当前权威来源发布完整 baseline。

这比"忠实复现历史 Context"简单，而且结果更对：新会话应该用它自己当前的文件状态，而不是被复制来的旧快照。

## 12. Provider 兼容

Canonical Session 允许连续 user 条目：

```text
CONTEXT agent-instructions
CONTEXT skill-catalog
CONTEXT runtime-context
USER direct prompt
```

当前有**两处**在合并相邻 user message：core runtime 请求前一次，host 的 LLM repair 管线里再无条件跑一次。两层重复合并会让第一层先抹掉条目边界，第二层再也无法给出准确的 repair 诊断。

本设计要求收敛到一处：保留 host repair 管线这一层（它同时处理字符串/列表混合内容和工具序列修复），移除 core runtime 的合并；请求准备层消费带 `_entry_id` 的内部表示，产出 repair 记录后再剥掉全部内部字段。

```yaml
repair:
  kind: merge_adjacent_users
  source_entry_ids: [ctx-1, ctx-2, ctx-3, user-4]
  output_index: 1
```

发给 Provider 的 message 不包含 `_entry_id`、`_context`、source 或 display metadata。

## 13. 可观察性与前端

### 13.1 Assembly trace

每次请求记录：

```yaml
request_id: ...
system_sections:
  - {name: platform:base, order: 100, status: included, chars: 1820}
contexts:
  - {name: agent-instructions, order: 100, action: published, reason: changed, revision: sha256:..., entry_id: ...}
```

普通日志只记录长度、hash、状态和来源标识，不记录正文。

**Provider 实际输入复用现有通道。** `PayloadLoggingLLMClient` 已经捕获完整的 system / messages / tools 和 repair 决策，并通过内部路由暴露。本设计把 Assembly trace 和 repair 映射写进它的 `decision_trace`，不新建第二套 Provider 输入调试栈——两套权威来源意味着它们迟早不一致。

### 13.2 Session projection

`TurnKind` 增加 `context`：

```python
class TurnKind(StrEnum):
    MESSAGE = "message"
    CONTEXT = "context"
    COMPACTION = "compaction"
```

Context projection 字段：`context_kind`、`context_key`、`context_name`、`context_order`、`context_action`、`context_revision`、`display_title`、`display_summary`、`sources`。

普通聊天页默认折叠；历史 REST 和流式事件必须生成相同 projection；Context 不参与真实用户消息的 optimistic reconciliation。

### 13.3 SDK 与内置 Web

共享层先做：agent-client schema、projection builder 的 context 条目处理、Context 显示状态判定、agent-react 通用 `ContextCard`。内置 Web 的同名组件消费同一判定。Debug 页面只在 `web/apps/web/src/`。

## 14. 兼容边界

### 14.1 旧 Session

不增加历史迁移脚本，也不改写旧条目。升级后第一次 live 请求：新 Registry 组装当前 Context → 可见历史找不到结构化 source → Projector 判 `published` → 在直接用户消息前写入完整 baseline → 后续统一按 revision 和可见性运行。

旧 system prompt 曾出现过 AGENTS.md 不影响判断，因为 Projector 不搜索文本。

"能打开、能继续聊"不能只靠"不改写历史"来证明。发布前必须用**冻结的迁移前会话 fixture**（DB + JSONL）实测，覆盖：general chat、`ship_attack` 遗留 SessionTemplate、builtin/hub/session-snapshot 三种 Solution 来源、虚拟 setup snapshot、已压缩历史、rewind 后的分支、`message=None` 的 fork 续跑。每个 fixture 通过真实 `SessionManager` 打开、继续一轮，断言旧条目逐字节不变。

### 14.2 旧 SDK

`MessageList` 用 `kind === "compaction"` 这类正向判断，未知 kind 落到普通消息分支。也就是说 **1.0.x 存量 SDK 接入方会把 Context 渲染成普通用户气泡**。仓库禁止新增任何版本协商或版本校验，所以这是明确接受的降级：内置 Web 和升级后的 SDK 显示折叠卡片，旧 SDK 显示成气泡。不为此增加开关或双链路。

### 14.3 逐字对拍

不保留旧 `PromptBuilder` 作为 oracle。取而代之：在第一步落地前，对一组覆盖主/子智能体、Mode、Headless、Solution/无 Solution 的组合，把当前 system prompt 存成 golden snapshot。之后每一步迁移显式更新对应的 golden 文件，diff 就是这一步实际改变了什么。这保留了"每步改动可见"的价值，但不需要维护一张迁移用的 order 对照表，也不需要让两套实现长期共存。

## 15. 测试策略

### 组装

新旧 golden snapshot diff 可解释；Section/Context name 重复报错；相同 order 按 name 稳定排序；空 provider；主/子智能体、planning/executing、headless、Solution/no Solution 组合。

### Instructions

Home、Solution、Role、Workspace root、嵌套 cwd；Workspace 边界内无 `.git` 时从 Workspace 根逐级检查到 cwd；同目录 override/AGENTS/CLAUDE fallback；多层全部合并；整体上限触发截断；安全软链接、越界软链接、悬空、循环、非普通文件；多个链接指向同一文件去重；Jinja render 和 StrictUndefined 失败记录候选诊断，不阻断其他有效说明文件。

### Context 生命周期

published(initial / changed / rehydrated)、retained、removed；`Unavailable` 不生成墓碑；compaction 后恢复；原始 JSONL 有条目但可见历史无条目；rewind 到旧 branch；旧 Session 首次 baseline；同一用户 turn 内工具修改 AGENTS.md 后下一 step 更新。

### 写入顺序

用测试 contributor 断言首轮历史顺序为三条 Context 后接直接用户消息（读真实 `JsonlHistoryStore.parent_id` 链）；`message=None` 续跑不写用户条目；工具调用中途的 Context 更新不破坏 assistant tool_call 与 tool result 邻接。

### Compaction

三条 Context 加一条用户消息只算一个 turn；摘要输入不含 Context 正文；压缩后下一次请求恢复 baseline；强制重试路径。

### Provider

Canonical 连续 user 条目；只在一层合并；source/`_context`/`_entry_id` 不上 wire；多模态 direct user message 与前置 Context 合并后图片下标正确；repair 诊断关联条目 ID。

### Projection / UI

WebSocket 流式和 REST 历史得到相同 Context projection；agent-client 与 apps/web 对同一状态作出相同判定；SDK `ContextCard`；Debug 页不进入 SDK 包；replay 不产生 Context 卡片。

## 16. 安全与隐私

- Workspace、Home、Solution 各自有独立授权根；软链接不能跨根。
- Context 正文会进入模型请求和 Session history，因此会随会话导出、分享和 replay 出现；任何现有"不得写历史"的数据（例如 user-profile）不能迁移为 durable Context。
- 普通日志不记录 Context 正文；完整 Provider payload 继续遵循已有授权和 payload capture 配置。
- Context renderer 读取外部内容时按不可信输入处理，保留文件边界并避免让路径或文件名伪造 XML 结构。
- 跨用户隔离、鉴权、密钥、任意代码执行和不可逆数据损坏仍由平台 enforcement 保证，不能只靠 System Section。

## 17. 不做的内容

- `resources.yaml` 或统一 FileResource manifest；
- 通用插件容器、scope waterfall、动态卸载；
- 完整重写 Session 为 DeepSeek Harness 的 `surface.nodes` 模型；
- Context 增量 patch、依赖图、跨 Context token 预算分配器（`agent-instructions` 的整体上限除外）；
- 把 `SkillMeta`、`Solution`、`SolutionRef` 收编到通用 Resource 基类；
- 迁移 user-profile 或 memory / auto-search 提醒；
- 子智能体的 Context 投影生命周期；
- 新建独立的 Provider Wire Input 调试栈；
- Windows daemon 的 path-aware Home / Workspace 说明文件发现；当前 Windows 路径只保留 inline Solution snapshot，避免用 POSIX runtime batch 或 host IO 错读另一侧文件系统；
- 为兼容旧 Session 或旧 SDK 而增加长期双链路、版本协商或历史改写。
