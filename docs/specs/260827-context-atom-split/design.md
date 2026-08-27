# 技术设计

## 1. 目标与边界

把当前 5 个 User Context 拆成 13 个原子来源，每个原子拥有稳定的 source identity 并独立判断 revision。顺带修掉拆分过程中暴露的两个真实缺陷。

**明确不做的事：**

- 不改 `ContextProjector` 的三动作状态机（`published` / `retained` / `removed`）。
- 不改 append-only 语义。旧快照一律不改、不删，模型看到全部历史版本，最新的在最后。
- 不引入新的状态机、编排层、会话生命周期分支或后端流程控制。
- 不增加环境变量。
- 不改"只在输入到达时检查"的边界，不在工具循环、后台心跳或 UI 事件上另起注入。
- 不改内部通知（后台任务、看板）触发 Memory 与自动技能检索的现状——那是独立问题，见第 9 节。

## 2. 变化速度分组

分组的判据是"一次会话里多久会变一次"，且必须以真实来源为准，不能按字段名想当然。

- **慢变化**：由部署环境、宿主机或日历决定。一次会话内几乎不动。
- **中变化**：由沙盒镜像、会话启动配置决定，或随用户偶发切换而变。
- **快变化**：智能体每走一步都可能改变它。

两个容易搞反的例子，这里写死结论：

- **直连网络能力是慢变化**。`NetworkEnv` 由 `probe_network()` 探测宿主机能不能连通 Google/百度，本质随服务器裸金属或部署环境变化，探针间隔 `PROBE_INTERVAL = 3600` 秒。它虽然在运行时被读取，但不属于 runtime 组。
- **沙盒预装能力是中变化**。它随沙盒镜像版本升级而变，不随会话内的操作变。

## 3. 两层 tree

```text
Context 原子（13 项）
│
├── 慢变化 · order 100–199
│   │
│   ├── platform-services / snapshot / platform-endpoints        · order 110 · 「平台服务」
│   │     来源      builtin/platform.py::build_platform_services_context（正文不变）
│   │     revision  request_origin + internal_services + public_services
│   │     身份      与现状完全一致，升级后对存量会话是 retained
│   │
│   ├── platform-services / snapshot / network-reach             · order 120 · 「直连网络」
│   │     来源      从 build_runtime_context() 抽出的 build_network_reach()
│   │     revision  NetworkEnv 枚举值（international / china / offline）
│   │
│   ├── platform-services / snapshot / online-services           · order 130 · 「可用服务」
│   │     来源      从 build_runtime_context() 抽出的 build_online_services()
│   │     revision  online=True 的 ServiceInfo 的 name/url/description
│   │
│   └── date-info / snapshot / today                             · order 140 · 「今天日期」
│         来源      builtin/runtime.py::build_date_reminder(context.current_date)
│         revision  仅 YYYY-MM-DD；只有跨天的长会话才会追加第二条
│
├── 中变化 · order 300–399
│   │
│   ├── sandbox-description / document / baked-manifest          · order 310 · 「沙盒环境说明」
│   │     来源      session_runtime.sandbox_agents_md_for_session()（resolver 不动）
│   │     可见路径  /root/.blade/SANDBOX_DESC.md
│   │     revision  烘焙文档正文（随沙盒镜像版本）
│   │     备注      不再经过 instruction discovery，见第 6 节
│   │
│   ├── runtime-context / snapshot / web-capabilities            · order 320 · 「联网检索」
│   │     来源      available_web_tools(context.tools) + 原有 WebSearch/WebFetch 说明
│   │     revision  本轮可见的 web 工具集合（WebSearch / WebFetch 的有无）
│   │
│   ├── runtime-context / snapshot / environment-variables       · order 330 · 「环境变量」
│   │     来源      builtin/runtime.py::build_env_keys_hint(context.env_keys)
│   │     revision  去重排序后的变量名列表（不含值）
│   │
│   ├── runtime-context / snapshot / working-directory           · order 340 · 「当前工作目录」
│   │     来源      builtin/workspace.py::build_cwd_info(tool_cwd, runtime_home, path_namespace)
│   │     revision  tool_cwd + runtime_home + path_namespace
│   │
│   └── agent-instructions / instructions / solution             · order 350 · 「方案说明」
│         来源      discovery 管线中 scope ∈ {solution, solution-role} 的文档，
│                   含 role 文档缺失时由 render_solution_instruction_body() 生成的 fallback
│         revision  这两个 scope 渲染后的正文
│         已知耦合  见第 3.1 节
│
└── 快变化 · order 500–599
    │
    ├── agent-instructions / instructions / home                 · order 510 · 「全局说明」
    │     来源      discovery 管线中 scope == home 的文档（/root/.agents/AGENTS.md）
    │     revision  该文件正文；不再混入平台烘焙内容
    │
    ├── agent-instructions / instructions / workspace            · order 520 · 「项目说明」
    │     来源      discovery 管线中 scope == workspace 的文档
    │     revision  项目内 AGENTS.md / CLAUDE.md 正文；智能体自己改写会在下次输入反映
    │
    ├── skill-catalog / catalog / available-skills               · order 530 · 「可用能力」
    │     来源      skills/prompt_contribution.py::render_skill_catalog（正文不变）
    │     revision  当前可发现技能目录
    │     身份      与现状完全一致
    │
    └── workspace-context / snapshot / directory-tree            · order 540 · 「工作区目录」
          来源      orchestrator/prompt.py::build_workspace_tree，每次输入重建
          revision  深度 2、上限 200 条目的目录树文本
          备注      配套删除一次性注入的进程内状态，见第 5 节
```

### 3.1 已知耦合：内置 Solution 模板确实插值了工作目录

`solutions/prompt_contribution.py::solution_template_context()` 把 `current_date`、`workspace_dir`、`sandbox_ports`、`mode_id` 交给 Jinja 模板。这不是假设——已核实至少两个内置模板真的插值了 `{{ workspace_dir }}`：

- `solutions/builtin/elite-design/roles/elite-design-designer/AGENTS.md.j2`（第 5、7、11、23、27、29 行）
- `solutions/builtin/skill_editor/roles/default/AGENTS.md.j2`（第 4 行）

所以在这两个 Solution 下切换工作目录时，「方案说明」原子会跟着「当前工作目录」原子一起重发。需求 1.2 在这些 Solution 下不成立。

**本次不处理**，两个理由：

1. 改模板就是改提示词，本仓库要求改提示词必须有用户的明确许可，不能夹带在重构里。
2. 这些模板插值 `workspace_dir` 是**有意的**——它们要告诉智能体把产物写到哪个目录。要治理只能换成让智能体从「当前工作目录」原子自己读，那是一次独立的提示词改动，有独立的回归风险。

拆分本身的目标是"平台不再把无关内容硬绑在一起"，这一点仍然达成。模板作者主动引入的耦合留给后续独立处理。

## 4. 装配与投影链路（不变）

```mermaid
flowchart LR
  IN["输入到达<br/>用户消息 / 空闲会话的后台通知 / 空闲会话的看板通知"]
  ASM["PromptAssembler.assemble_contexts()<br/>按 order 依次渲染 13 个原子"]
  PROJ["ContextProjector.project()<br/>逐原子比对 (kind,key) 的最新可见条目"]
  APP["open_step() 按 order 追加 published/removed 条目<br/>再追加直接用户消息"]
  IN --> ASM --> PROJ --> APP
```

每个原子的判定规则完全一致，不逐条重复：

| 可见历史状态 | 本次结果 | 动作 |
| --- | --- | --- |
| 无可见条目，本 session 也没见过 | Present | `published` / reason=`initial` |
| 有可见条目，revision 不同 | Present | `published` / reason=`changed` |
| 本 session 见过，但可见条目已被压缩掉 | Present | `published` / reason=`rehydrated` |
| 有可见条目，revision 相同 | Present | `retained`，不写历史 |
| 有可见条目，本次没有内容 | Absent | 追加一条 `removed` 标记 |
| 渲染抛异常 | Unavailable | `retained`，保留已有可见版本 |

拆分之后，`ForcedCompactionContextRehydrator` 用本轮冻结的 assembly 逐原子判断，只恢复真正被压掉的那几个，不再整块重发。

## 5. 修复工作区目录树的往返

删除 `orchestrator/chat.py` 里的 `_workspace_tree_injected_sessions` 集合与 `_maybe_build_workspace_tree()`，两个调用点（`chat.py:706`、`chat.py:1642`）改为直接调用 `build_workspace_tree()`。

**每次输入重建 ≠ 每次输入追加。** 重建出来的树进 `context_revision()`，与可见历史里最新那条比对，一致就是 `retained`，不写历史。只有目录树真的变了才追加。成本是每次输入一次深度 2、上限 200 条目的宿主侧遍历。

空工作区分两种情况，都走投影器的通用规则，不给目录树开特例：

- **一直为空**：`build_workspace_tree()` 返回 `None` → `Absent`。此前从未 `Present` 过，投影器直接返回 `None`，不产生任何条目。
- **曾经非空、之后被清空**：同样是 `Absent`，但存在可见条目，于是追加一条 `removed`。这是**正确的**——工作区真的空了，该让模型知道，而不是继续按一份过时的目录树判断。

## 6. 沙盒说明独立，且不再覆盖用户全局说明

### 6.1 现状的两个缺陷

`_docker_agent_home.py::install_agent_home()` 当前的命令是：

```sh
mkdir -p /root/.agents && cp /opt/blade/sandbox-meta/AGENTS.md /root/.agents/AGENTS.md && <git identity>
```

无条件覆盖。用户写进 `/root/.agents/AGENTS.md` 的全局约定，每次建容器都被平台抹掉。

同时 `instructions/prompt_contribution.py` 里：

```python
selected_fallbacks = [item for item in inline_sources if item.scope not in primary_scopes]
```

`sandbox_agents_instruction()` 构造的 inline 来源挂的是 `scope="home"`，而 `/root/.agents/AGENTS.md` 已被 discovery 发现为 home scope，于是这份 inline 沙盒说明**永远被丢弃**。今天沙盒说明能进提示词，完全依赖上面那个覆盖行为。

### 6.2 改法

容器 HOME 初始化命令改为：

```sh
mkdir -p /root/.agents/skills /root/.blade &&
cp /opt/blade/sandbox-meta/AGENTS.md /root/.blade/SANDBOX_DESC.md &&
( cmp -s /opt/blade/sandbox-meta/AGENTS.md /root/.agents/AGENTS.md &&
  rm -f /root/.agents/AGENTS.md || true ) &&
<git identity>
```

三点说明：

1. `SANDBOX_DESC.md` 每次建容器都覆盖写，它是平台文件，智能体改坏了下次自己恢复。
2. **不加 `chmod 444`。** 按本仓库的设计不变量，智能体是"可信但会犯错的协作者"，误改风险用提示词解决而不是文件权限。注入正文里写明"由平台维护，请勿修改"。
3. 清理只在**逐字节相同**时执行。用户改过的一律保留。这是一次性过渡逻辑，代码里注明"存量 home 卷全部轮换后可删"。本仓库默认不做向前兼容，这里破例的理由是：不清理的话，存量 home 卷里那份平台拷贝会被 discovery 当成用户全局说明再读一遍，和新的沙盒说明原子内容完全重复。

镜像里烘焙路径 `/opt/blade/sandbox-meta/AGENTS.md` **不动**——Dockerfile 里那条注释是对的，`/root/.blade` 会被持久化 user-home 卷遮蔽，所以只能在容器启动、卷挂好之后再拷进去。

### 6.3 注入路径

`orchestrator/prompt.py::build_prompt()` 里把 `sandbox_agents_md` 塞进 `inline_instructions` 的那段整体删除，`sandbox_agents_instruction()` 与 `BAKED_AGENTS_VISIBLE_PATH` 一并从 `instructions/` 移走。`sandbox_agents_md` 改为 `AssembleContext` 的一个字段，由新的 `builtin/sandbox_description.py` 独立渲染。

resolver（`session_runtime.sandbox_agents_md_for_session()`，含进程级缓存与 in-flight 去重）完全不动。

## 7. agent-instructions 按 scope 拆成三个原子

### 7.1 难点

`render_agent_instructions_context()` 是一次跑完的管线：runtime 批量 discovery → 读取 → 模板渲染 → fallback 选择 → 合并 → 128KB 预算截断 → 渲染成一个 `<agent_instructions>` 信封。其中 fallback 选择依赖**跨 scope** 的 `primary_scopes`，预算截断也是跨 scope 全局分配。

如果直接注册三个 renderer，每个都会把这条管线跑一遍——而 discovery 要 exec 进容器做批量读取，跑三遍不可接受。

### 7.2 改法：一次管线，三个信封

管线本身一行不改，只在末端拆信封：

1. `instructions/renderer.py` 增加 `render_instruction_blocks()`，返回每份文档渲染后的 `(scope, block_text, diagnostic_index)` 序列。128KB 预算仍按现有的 scope 顺序全局分配，行为逐字不变（这一点的取舍见第 12 节 R2）。现有的 `render_agent_instructions()` 改为在它之上拼装，供既有调用方继续使用。
2. 新增 `wrap_instruction_blocks(blocks)`，把任意一组 block 包成一个 `<agent_instructions>` 信封。
3. 三个薄 renderer 各自按 scope 过滤 block、包信封、产出自己的 `ContextValue`；`display.sources` 只带本组的诊断项。

### 7.3 一次装配内共享管线结果

`AssembleContext` 增加一个字段：

```python
shared: dict[str, Any] = field(default_factory=dict, compare=False)
```

三个 renderer 走同一个入口：

```python
_INSTRUCTIONS_KEY = "agent-instructions:blocks"

async def _instruction_blocks(context: AssembleContext):
    task = context.shared.get(_INSTRUCTIONS_KEY)
    if task is None:
        task = asyncio.ensure_future(_load_instruction_blocks(context))
        context.shared[_INSTRUCTIONS_KEY] = task
    return await task
```

用 Task 而不是裸结果缓存，是为了将来 `PromptAssembler` 若改成并发渲染也不会重复跑管线。`AssembleContext` 每次装配都新建，缓存不跨请求。

### 7.4 失败按 scope 归因

失败分两层，处置不同：

- **共享 discovery 失败**（`discovery_errors` 非空，或容器批量 exec 整体抛异常）：此时对任何一个 scope 都一无所知，三个原子一起返回 `Unavailable`，各自保留上一版可见内容。为罕见失败路径拆成多次容器往返不划算，见第 12 节 R1。
- **单份文件读取失败或模板渲染失败**：`InstructionDiagnostic` 本来就带 `scope`，所以 `_uncovered_transient_failure()` 改为**按 scope 返回错误码字典**，只让出问题的那个 scope 对应的原子 `Unavailable`，另外两个正常投影。这一条是本次新增的隔离能力，拆分前做不到。

## 8. 前端：连续 Context 折叠成一行

### 8.1 三个展示面

| 位置 | 现状 | 本次是否改 |
| --- | --- | --- |
| `apps/web/.../DeveloperMessageList.tsx::ContextEvent` | 一条一行 `<details>`，展开显示正文 | 改 |
| `apps/web/.../ContextCard.tsx`（经 `message-list-blocks.ts` / `LiteMessageList`） | 一条一张卡片，展开显示摘要 | 改 |
| `packages/agent-react/.../ContextCard.tsx` | 一条一张卡片 | 改（新增 `ContextGroupCard` 导出） |
| `apps/web/src/components/ship-attack/ShipAttackRootMessage.tsx:31` → `SteppedMessageView` / `FullscreenSteppedView` | 一条一张卡片，共 6 个调用点 | **不改**，见第 12 节 R3 |

主聊天 `MessageList.tsx:187` 是 `showContexts: false`，不受影响。`agent-react/MessageList.tsx:124` 直接过滤掉 context，也不受影响。

各展示面**展开后的内容契约本次不动**：调试日志继续显示 `context_content` 正文，Lite 视图和 SDK 卡片继续只显示 `display.detail` 摘要。理由见第 12 节 R4。

两个 `ContextCard.tsx` 目前几乎逐行相同，正是 CLAUDE.md 记录的那道 SDK / 内置 Web 裂缝。

### 8.2 共享判定，各自排版

判定放 `packages/agent-client/src/schemas/context.ts`（`getContextDisplayState` 已经在这里）：

```ts
/** 输入是渲染序列里每一项的 context kind（非 context 项传 null），
 *  输出是每一段连续 context 的下标数组。纯函数，与任何 UI 类型无关。 */
export function groupAdjacentContextRuns(
  kinds: readonly (string | null)[],
): readonly (readonly number[])[]

export interface ContextGroupDisplayState { title: string; summary: string; count: number }
export function getContextGroupDisplayState(
  contexts: readonly ContextProjectionData[],
): ContextGroupDisplayState
```

三个展示面各自把自己的序列映射成 `(string | null)[]` 喂进去，拿到分组下标后按自己的样式渲染折叠行；样式和排版允许各写一份，判定不允许。

`agent-react` 增加导出 `ContextGroupCard`，SDK 接入方才有一行展示可用；内置 Web 的 `ContextCard` 保持单条渲染，供展开后复用。

### 8.3 两个实现约束

- **展开状态的 key 用组内第一条的 `entry_id`**。流式时同一组的条目陆续到达，组会边渲染边变长，key 若含数量或末条 id，用户展开的面板会被收回去。
- **块类型和组件类型也必须稳定，不只是 key**。只产出 `context_group` 一种块，单条也不例外；卡片单条与多条共用同一个 `<details>` 外壳。key 稳定但组件类型变了，React 照样重挂 `<details>`，效果和 key 变了一样。
- **`ContextDivider` 的插入判断作用于组，不是组内每一条**。当前逻辑是"前一个 turn 是有正文的 assistant turn 就插分隔线"（`DeveloperMessageList.tsx:641`），折叠后每组最多一条分隔线。

流式与历史两条通道走的是同一个序列，分组是纯函数，因此结果天然一致——但仍要按本仓库的惯例两条通道都验证。

## 9. 覆盖面自查结论

### 谁调用

| 入口 | 是否投影 Context | 说明 |
| --- | --- | --- |
| `orchestrator/chat.py` → `open_step()` | 是 | 真实用户消息 |
| `_engine_runtime._background_wake_prompt()` → `engine.chat()` | 是 | 后台任务完成，**仅目标会话空闲时** |
| `server/routes/_agent_board_notify.py` → `engine.chat()` | 是 | 看板通知，**仅目标会话空闲时** |
| `append_pending_user_message()` → `core/runtime/loop.py::_inject_pending_user_messages()` | 否 | 会话运行中到达的通知直接进 loop，不重新装配 |
| `chat.py::_build_current_system_assembly()` | 否 | 工具往返只刷新 system prompt |
| `_engine_fork_helper.py::spawn_fork_agent()` | 否 | 见下 |

**运行中会话收到的通知不刷新 Context，这是已知且接受的边界**，符合"不在工具循环里另起注入"的约束。本次不改。

**子智能体（fork）不走 `ContextProjector`**：`_engine_fork_helper.py::_child_context_texts()` 把 assembly 里所有 Present context 的正文用 `\n\n---\n\n` 拼成一段初始 user prompt。拆分后段落从 5 段变 13 段，内容总量不变，顺序由 `order` 决定。fork 路径不传 `workspace_tree`，目录树原子在子智能体侧恒为 `Absent`——与现状一致。

### 谁消费

- 事件与历史两条通道：`projections/_context.py::build_context_turn()` 对 kind/key 只做类型校验不做枚举，新增 kind 不需要改。
- 前端排序按 `sequence`，`context_order` 只做校验和透传（`agent-client/src/schemas/context.ts:67`），所以改 order 值不会让新旧条目乱序。
- `browser-extension` 通过 `#blade-agent-ui` 别名编译 `apps/web/src/agent/`，`ContextCard` 在这棵树内。分组函数放 `agent-client`（外部包）符合别名约束——`DeveloperMessageList.tsx:18` 已经这样 import。
- 受影响的既有测试：`tests/test_fork_pause_resume.py`（断言 context 名字序列，改动最大）、`tests/test_orchestrator_prompt.py`、`tests/test_docker_agent_home.py`、`tests/test_projection_context.py`、前端 `message-list-blocks.test.ts` 与 `DeveloperMessageList.test.ts`。

### 输入形态

- `path_namespace`：`sandbox` / `native`（含 Windows daemon）。`build_cwd_info()` 的分支原样保留在"当前工作目录"原子里。
- Windows daemon 下 `instruction_config` 走的是 host-only 分支（`home_file_system=None`），home scope 恒为空 → "全局说明"原子 `Absent`，不产生条目。
- 沙盒说明 resolver 在 daemon runtime 下返回 `None` → "沙盒环境说明"原子 `Absent`。
- headless 与 child agent 复用同一条装配链路，不需要单独分支。
- **replay 不装配也不投影**：`orchestrator/replay.py` 直接复制源历史的消息、工具结果与状态，全程不碰 `PromptBuilder` / `PromptAssembler` / `ContextProjector`。回放切回自主模式后的第一次真实 chat 才走投影，届时按普通规则逐原子判断。实施时不要在 replay 期间重新渲染或投影 Context。

### 时序

- 会话清理：`chat.py::cleanup_session()` 里 `_workspace_tree_injected_sessions.discard()` 随集合一并删除；`_context_projector.clear_session()` 保留。
- 存量会话跨版本恢复：旧的 5 条合并快照留在历史里（append-only，本来就该留）。新的 13 个原子中，`platform-endpoints` 与 `available-skills` 身份不变直接 `retained`；其余 11 个是新 identity，首次输入时按 `initial` 追加。

  拆分前的三个 contribution name（`agent-instructions` / `runtime-context` / `workspace-context`）注册成**恒为 `Absent` 的墓碑**（`builtin/retired_contexts.py`，order 10–12）。这不改投影器，只是复用现成的 `Absent` → `removed` 路径：老会话第一次输入时各追加一条撤回标记，之后一律 `retained`；新会话从来没有过这些身份，投影器直接返回空，不产生任何条目。

  为什么要墓碑而不是"留着不管"：这三个身份不再有任何 renderer，因此**再也不会被更新**。用户后来删掉一个说明文件时，新的 `agent-instructions/workspace` 会正常产出 `removed`，但旧的 `baseline` 块里引用那份文件的正文永远撤不回来，会和新原子互相矛盾。墓碑是一次性迁移代码，等没有跨版本会话之后整个模块可以删掉。

## 10. 测试策略

按本仓库"默认不加测试，只加能抓住未来回归的"原则，只加四类：

1. **原子隔离**（新增，Python）：构造两次装配，只让工作目录变化，断言只有 `working-directory` 是 `published`，其余 12 个 `retained`。这是整个拆分的核心不变量。
2. **目录树往返**（新增，Python）：同一会话连续三次输入、工作区不变，断言只追加一条目录树条目；改变工作区后第四次输入追加第二条。这是刚修复的真实 bug。
3. **HOME 初始化命令**（改现有 `tests/test_docker_agent_home.py`）：断言命令写 `/root/.blade/SANDBOX_DESC.md`、不写 `/root/.agents/AGENTS.md`、清理带 `cmp -s` 条件。这是刚修复的真实 bug。
4. **分组纯函数**（新增，前端）：`groupAdjacentContextRuns` 的空序列、单条、连续多条、被非 context 项打断这四种形态。

**不加**：各原子的正文文案断言（本仓库明令不给提示词文案加字符串断言）；order 数值的逐项断言——只加一条"慢 < 中 < 快"的分组不变量断言，防止以后新增原子选错号段。

## 11. 安全考虑

- 目录树的文件名中和逻辑（`_sanitize_tree_name()`）随 `build_workspace_tree()` 原样迁移，拆分不改变注入面。
- 环境变量原子仍然只列变量名不列值，正文里"不要打印或回显这些变量的值"的提示保留。
- `platform-endpoints` 里"内部地址不得写入网页或用户链接"的使用规则原样保留在同一个原子内，不与公开地址拆开——拆开会让规则和它约束的对象分处两条消息。
- 沙盒说明来自平台镜像，不是用户输入，但仍作为普通 Context 正文注入，不提升到 System Section。

## 12. 评审意见与处置

2026-08-27 由 Codex 对本套文档做了一轮对抗性评审，共 10 条。其中 3 条抓到了本文档的**事实错误**（内置模板确实插值 `workspace_dir`、replay 不走装配链路、遗漏了 ship-attack 展示面），已直接改正。下面记录**被拒绝或只部分采纳**的意见及理由，避免后续重复讨论。

### R1 · 部分采纳 — 「共享 instruction 管线的失败传播违反原子隔离」

**意见**：设计规定 `_load_instruction_blocks()` 任意失败会让 solution / home / workspace 三个原子一起 `Unavailable`，与"原子独立失败"矛盾；建议共享 discovery 但按 scope 保留独立错误状态。

**处置**：按 scope 归因这件事**采纳了能做的一半**，见 7.4——单份文件读取失败和模板渲染失败已按 scope 隔离，这是拆分前做不到的新能力。

**拒绝的一半**：共享 discovery 整体失败时仍然三个一起 `Unavailable`。discovery 是一次进容器的批量 exec，失败时对任何 scope 都一无所知，没有可归因的信息。要做到真隔离必须把一次 exec 拆成三次，为一条罕见失败路径给每一轮输入增加两次容器往返，不划算。需求 1.5 已按此改写。

### R2 · 拒绝 — 「128KB 全局截断预算会重新引入跨原子耦合」

**意见**：三个 instruction 原子共享全局预算，home 变长会改变 workspace 的截断位置，导致 workspace 原子在自身文件没变的情况下重发；建议改成每个原子独立预算。

**拒绝理由**：

1. **触发条件几乎不可达**。单份说明文件上限 `MAX_INSTRUCTION_FILE_BYTES = 64KB`，要撑爆 128KB 全局预算需要三份以上都接近上限的说明文件，总量超过 4 万汉字。真实项目里没有见过。
2. **改了代价更大**。每组独立预算意味着最坏情况从 128KB 放大到 192KB 甚至 384KB，这是**必然发生**的提示词体积膨胀，换一个几乎不会发生的耦合。用确定的成本换不确定的收益，不划算。
3. **截断本来就是降级路径**。内容多到保不住的时候，优先保证总量可控，比保证原子隔离更重要。

保留全局预算，在 7.2 标注这个已知取舍。

### R3 · 部分采纳 — 「遗漏了 ship-attack 展示面」

**意见**：`ShipAttackRootMessage` 直接渲染 `ContextCard`，被 `SteppedMessageView` 与 `FullscreenSteppedView` 使用，共 6 个调用点，应纳入分组改造。

**处置**：**事实采纳**——文档第 8.1 节已补上这个展示面，之前写"三个展示面"是错的。

**拒绝改造它**：`SessionTemplate` 在本仓库已废弃，只保留 `ship_attack` 一条且禁止新增条目。为一个废弃形态改 6 个调用点的 map 逻辑，会把前端改动扩大近一倍，收益是让一个正在退场的页面少几行。分组判定放在 `agent-client` 里，将来真要接，改这 6 处随时可以。写进 PR 的"本 PR 不做什么"。

### R4 · 拒绝 — 「展开后应该逐条显示正文，`ContextCard` 只显示摘要」

**意见**：`ContextCard` 展开区只渲染 `display.detail`，不渲染 `context_content`，用户看不到目录树、环境变量等实际内容，验收标准无法满足。

**拒绝理由**：这不是缺陷，是**故意的产品分工**。调试日志（`DeveloperMessageList`）是给内部排查用的，显示原始正文；Lite 视图和 SDK 卡片面向业务用户，只给摘要——本仓库的目标用户是财务、法务、市场等非技术人员，把 `<system-reminder>` 原文摊给他们看是倒退。

本次改的是"一批注入折叠成一行"，不是"改变每条注入展示多少内容"。后者是独立的产品决定，要改需要单独立项。需求 5.2 的措辞已改清楚，避免被读成扩大范围的依据。

### 第二轮（PR #1992）· 三条全部采纳

第二轮 Codex 只提了 3 条，全是真问题，其中两条是本文档自己写死的规则被实现违反了。

- **R6 · 角色模板渲染失败会连累另外两个说明原子**。`_load_instructions()` 在 `render_solution_instruction_body` 抛异常时直接 return，把已经读好的 home 与 workspace 文档一起丢掉；那两个原子看到空内容返回 `Absent`，于是用户的全局说明和项目说明被投影成 `removed`——比不修更糟。改为记下 solution-role 的错误后继续走完管线。回归测试 `test_role_render_failure_keeps_other_scopes_available` 已验证修复前确实失败。
- **R7 · 相邻判定各写了一份**。`message-list-blocks.ts` 用 buffer 语义自己判定相邻，调试日志用共享的 `groupAdjacentContextRuns`——正是 8.2 节禁止的事。改为两处都从共享 helper 拿分组边界。
- **R10 · 目录树扫描失败被当成"工作区为空"**。`build_workspace_tree()` 把 `OSError` 吞掉返回 `None`，和"确认为空"无法区分。改成每次输入重扫之后，挂载短暂不可用或权限抖动会让目录树原子返回 `Absent` → 追加 `removed`，等于告诉模型之前那份目录结构不再适用；下一轮扫描成功又整个重发，正是这次改动要消除的那类重复。改为扫描失败时抛 `WorkspaceTreeScanError`，`AssembleContext` 带一个 `workspace_tree_scan_failed` 标志，原子据此返回 `Unavailable` 保留上一版。确认为空仍然产出 `removed`。注意 `_collect_tree_lines()` 内部也吞着 `OSError`：**根目录**列不出来必须往上抛，否则上层拿到空结果照样当成"确认为空"；**子目录**列不出来则继续吞掉——那时根目录已经读到了，少一层子节点仍是一份真实的树，不该让整棵降级。
- **R11 · 存量平台拷贝的清理判据（4 轮反复后的收敛结论）**。这一处评审来回了四轮：先说"只对比当前版本会把老版本的平台拷贝永远留下"，再说"首行判据会误删用户追加的内容"，再说"改名虽然保住备份，但用户的规则照样失效"。来回本身说明这里没有一条规则能同时满足两个目标，所以停止逐条打补丁，改为把不变量写死：

  > **只在能逐字节证明"这份文件就是当前平台清单的拷贝"时才移开，其余一律原样留着生效。**

  为什么这样取舍：持久化 HOME 会跨镜像升级存活，清单正文随之变化，因此**老版本的平台拷贝和用户在同一标题下改过的文件在原理上无法区分**。猜错的两个方向代价不对等——让用户自己的规则悄悄失效是活的功能回归；留一份过时清单是有界的质量问题，随卷轮换自然消失，而且当前的沙盒说明本来就通过独立的 `sandbox-description` 原子送到模型面前。两害相权，选永远不让用户内容失效。

  同时移开而不是删除：证明成立时也保留 `AGENTS.md.platform-backup`（discovery 的候选名是精确匹配，不会读到它），代价为零。

  没有采纳「维护已知版本 hash 清单」：那份清单要跟着每次镜像改动手工同步（该文件历史上改过 12 次），漏一次就退化，而且它只提高识别率，消除不了误判本身。

- **R13 · 空工作区被当成"没扫过"**。`tree=None` 有两个含义——确认工作区为空，或者根本没扫。分成 `workspace_tree` + `workspace_tree_scan_failed` 两个参数传就分不出来，于是空工作区在每个工具往返的 system prompt 刷新里都会重扫一遍。收成一个 `WorkspaceTreeScan` 值，`None` 才表示没扫过。
- **R12 · 目录树扫描阻塞事件循环**。扫描要 stat 每个条目，工作区在慢速 bind mount 或网络盘上时会卡住；原来它跑在事件循环线程上，会连累同进程里其它会话。这次改动把扫描从「每会话一次」变成「每次输入一次」，等于放大了这个暴露面。已和 `_build_prompt` 一样丢进线程池。
- **R9 · 嵌套卡片的开合状态串味**。分组卡片会把单条卡片套在自己里面，而 Tailwind 的 `group-open:` 是无名选择器——外层 `<details>` 一展开，里面所有子卡片的箭头都会跟着转，尽管它们自己还是收起的。改成具名 group（`group/context-group` 与 `group/context-card`），两层各管各的。SDK 打包的兜底样式表 `agent-react/src/style.css` 里有同一个问题的另一份实现（`.blade-chat-context-card[open] .blade-chat-context-chevron` 是后代选择器），一并收窄成直接子代选择器；顺带给 `.blade-chat-context-group-items` 补上没有 Tailwind 时的布局。
- **R8 · 流式中途块类型会切换**。第一条 Context 到达时发单条块，第二条到达时同一个 key 变成分组块，React 看到组件类型变了就重挂 `<details>`，把用户刚展开的行收起来。8.3 节只写了 key 要稳定，漏了类型也要稳定。改为只产出 `context_group` 一种块，单条和多条共用同一个卡片外壳。

### R5 · 采纳 — 其余五条

- **bootstrap 未接线**（`build_prompt_registry()` 必须显式调用新 registrar）：真漏了，tasks.md 任务 3 已补，并加了 freeze 后包含 `sandbox-description` 的断言。
- **空工作区的 `removed` 语义自相矛盾**：需求 2.5 拆成两条——一直为空不产生条目；曾经非空后被清空按通用规则产出 `removed`，因为那是应该让模型知道的真实变化。
- **replay 描述不准确**：已改正，见第 9 节「输入形态」。
- **任务 1 的注册数量表述含糊**：tasks.md 已改为写明每个阶段完成后的确切总数。
- **验收标准 1.2 在 `Absent` 原子上不成立**：`Absent` 且无可见条目时投影器直接返回 `None`，不是 `retained`。需求 1.2 已改写，测试也按"先构造全 Present 基线"来写。
