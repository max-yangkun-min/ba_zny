# 需求文档

## 简介

当前 Blade Agent 的技能工具调用采用 `ListSkillTools -> RunSkillTool` 两段式流程：模型先通过 `ListSkillTools(skill_id)` 获取工具及参数 Schema，再把真实参数包装进 `RunSkillTool(skill_id, tool_name, args)` 里执行。这个方案在工程上可用，但它把关键 Schema 放在 prompt 文本中，而不是放进模型真正的 `tools` 字段，导致弱模型更容易漏步骤、拼错参数、或构造出不符合预期的 `args` 对象。

本期目标是引入 `LoadSkillTools`，把 skill 中的 LangChain tools 动态注入到当前 loop 的真实 tool registry 中，让模型在下一轮直接 function-call 这些工具；同时保留 `RunSkillTool` 作为兼容路径，避免一次性打断现有链路。

本期需要同时解决三类问题：

- `ListSkillTools` 不再把完整 Schema 以文本形式塞给模型
- 当前 loop 必须支持运行中动态扩展工具集，而不是只在启动时做一次快照
- 动态 skill tool 的执行结果要继续被历史压缩、归档、统计、skill 绑定等下游逻辑正确识别

## 现状与问题

1. `ListSkillTools` 当前会返回每个工具的完整 `args_schema`，模型需要自己从文本里读 Schema，再手工拼装 `RunSkillTool.args`。
2. `RunSkillTool` 的对外参数结构本质上只有一个通用的 `args: object`，没有把 skill tool 的真实参数 Schema 暴露为 LLM 原生 function schema。
3. 当前 runtime 会在 loop 开始前生成一次 `tool_specs` 快照，后续各轮模型调用都复用同一份列表，无法在运行中新增工具。
4. `RunSkillTool` 目前带有“必须先 `ListSkillTools`”的前置 gate；这条路径兼容老行为，但对弱模型是额外心智负担。
5. 历史压缩、归档、autotune、plan progress 等多处逻辑直接以 `RunSkillTool` 作为 skill 工具的识别依据；若改成“直接调用真实工具”但不补充 skill-origin 标记，会出现隐式回归。

## 关键决策

| ID | 决策 | 理由 |
|----|------|------|
| **D-01** | 本期新增 `LoadSkillTools(skill_id, tool_names?)`，作为动态注入 skill tool Schema 的正式入口 | 让 skill tool 通过真实 function calling 暴露给模型，而不是继续依赖 prompt 内嵌 Schema |
| **D-02** | `ListSkillTools` 改为只返回摘要信息：`name`、`display_name`、一句话 `description`，不再返回 `args_schema` | 避免把完整参数 Schema 继续放进 prompt 文本 |
| **D-03** | 动态加载范围限定为当前 `session_id + loop_name`，不修改全局 root registry，也不跨 chat run 持久化 | `LoadSkillTools` 的语义是当前 loop 内的临时能力扩展，不能污染其它会话或子 loop |
| **D-04** | 当前 loop 的模型请求必须逐轮刷新 `tools` 列表，确保 `LoadSkillTools` 在下一轮即可生效 | 若仍沿用启动时快照，动态加载不会真正出现在模型可见工具集中 |
| **D-05** | `RunSkillTool` 继续保留，且原有 “先 List 再 Run” gate 在兼容路径上继续有效 | 降低迁移风险，给现有 prompt、历史测试和老模型保留 fallback |
| **D-06** | skill tool 名称冲突采用 fail-fast 策略；若与当前 loop 已注册工具重名，`LoadSkillTools` 整体失败，不做静默重命名 | 自动重命名会让调试、历史回放和诊断复杂度显著上升 |
| **D-07** | 动态加载后的 skill tool 执行结果必须携带 machine-readable 的 `skill_origin` 信息 | 归档、压缩、统计、UI 展示、plan progress 等下游需要继续识别“这是来自 skill 的工具调用” |
| **D-08** | `GetSkillContent` 不自动加载 skill tools；是否加载由模型或调用方显式发起 `LoadSkillTools` 决定 | 避免一读 skill 就把全部工具塞进当前 loop，扩大 prompt/tool 面积与冲突风险 |

## 需求

### 需求 1 - `ListSkillTools` 只负责发现工具，不再暴露完整 Schema

**用户故事：** 作为模型调用链设计者，我希望 `ListSkillTools` 只告诉模型“这个 skill 里有哪些工具”，而不是把参数 Schema 作为 prompt 文本返回，从而把真实参数约束交给 function calling。

#### 验收标准

1. 当调用 `ListSkillTools(skill_id)` 成功时，返回结果中的每个工具只包含 `name`、`display_name`、一句话 `description` 三个摘要字段。
2. `ListSkillTools` 返回中不应再包含 `args_schema`、`parameters` 或等价的完整 JSON Schema 字段。
3. 返回结果应明确提示后续推荐链路：先查看工具摘要，再调用 `LoadSkillTools` 把需要的工具注入当前 loop。
4. 当 skill 不存在或不包含 `tools.py` 时，返回行为应与当前 skill 发现链路保持兼容，不得引入新的模糊错误。

### 需求 2 - `LoadSkillTools` 能把指定 skill tools 动态注入当前 loop

**用户故事：** 作为模型，我希望在确认 skill 中有哪些工具后，把其中一个或多个工具作为真实函数加载进当前会话，让我下一轮能直接调用它们。

#### 验收标准

1. 当调用 `LoadSkillTools(skill_id)` 且未传 `tool_names` 时，系统应将该 skill 的全部可加载工具注入到当前 loop。
2. 当调用 `LoadSkillTools(skill_id, tool_names=[...])` 时，系统应只注入被显式选中的工具，并校验所选名称必须真实存在。
3. `LoadSkillTools` 成功后，返回结果应包含本次实际加载的工具列表与数量。
4. `LoadSkillTools` 不应要求调用方必须先成功执行 `ListSkillTools` 才能生效。
5. 当 skill 不存在、工具名不存在、或当前 loop registry 不支持动态加载时，系统应返回明确错误。

### 需求 3 - 动态加载后的工具必须在下一轮以真实 function schema 暴露给模型

**用户故事：** 作为模型，我希望在 `LoadSkillTools` 执行后，下一轮能直接看到这些工具的真实参数 Schema，并按普通 tool 的方式 function-call 它们。

#### 验收标准

1. `LoadSkillTools` 成功后，当前 loop 的下一次 LLM 请求应在 OpenAI `tools` 字段中包含新加载的 skill tools。
2. 模型对这些 skill tools 的直接调用应走原生 function-calling 参数校验，而不是再套一层 `RunSkillTool.args`。
3. 动态 skill tool 的调用返回应与普通 tool call 一样进入 `assistant -> tool -> assistant` 的 loop 过程。
4. 当前 chat run 的 root loop、fork loop、恢复后的 child loop 等所有 agent loop 入口都应遵循同样的“逐轮刷新 tools”语义，不能只在 root loop 生效。

### 需求 4 - 动态工具加载必须严格作用域隔离，并显式处理名称冲突

**用户故事：** 作为系统维护者，我希望某个 loop 中加载的 skill tools 只影响这个 loop 本身，不会污染其它 loop 或会话；同时工具重名时应快速失败，避免出现不可预测行为。

#### 验收标准

1. 动态加载的 skill tools 仅在当前 `session_id + loop_name` 生效，不会自动出现在其它 session 或其它 loop 中。
2. 父 loop 已加载的 skill tools 不应自动泄露到新的 fork loop；子 loop 需要时应自行调用 `LoadSkillTools`。
3. 动态加载状态不应跨 chat run 持久化；新一轮 root chat 默认仍从 mode-filtered 基础工具集开始。
4. 当待加载 skill tool 的 LLM-visible 名称与当前 loop 中已有工具重名时，`LoadSkillTools` 应返回明确冲突错误，且本次加载整体失败，不允许部分成功。

### 需求 5 - 动态 skill tool 必须保留现有 skill 执行语义与下游识别能力

**用户故事：** 作为平台开发者，我希望动态 skill tool 虽然改成了“直接 function call”，但它在 skill 绑定、依赖安装、运行注入、归档和统计上的行为仍与 `RunSkillTool` 保持一致。

#### 验收标准

1. 动态 skill tool 首次真正执行时，应像当前 `RunSkillTool` 一样触发 skill 绑定 / first-skill-use 逻辑，且参数校验失败的空调用不应触发绑定。
2. 动态 skill tool 执行时，应继续使用当前 skill 执行链路已有的 sandbox_type、`session_dir`、`skill_state_dir`、依赖安装与适配器调用逻辑。
3. 动态 skill tool 的结果中应包含结构化的 `skill_origin` 信息，至少能标识 `skill_id`、实际 `tool_name` 与调用模式。
4. 历史压缩、归档、autotune、plan progress、UI 工具展示等依赖 skill 工具识别的逻辑，应能继续把动态 skill tool 当作“来自 skill 的工具调用”处理，而不是退化成普通匿名工具。
5. 兼容路径下，`RunSkillTool` 继续可用，且原有“必须先 ListSkillTools”校验、错误提示与测试语义保持成立。

## 非目标

- 本期不删除 `RunSkillTool`
- 本期不自动把 `GetSkillContent` 升级为“读取 skill 时自动加载全部工具”
- 本期不实现动态卸载 skill tools
- 本期不实现跨 chat run / 跨 session 持久化的已加载工具状态
- 本期不通过自动重命名解决工具名冲突
- 本期不重写所有旧 prompt、手工测试脚本或调优文档，只保证新路径可被逐步采用

## 依赖与关联

- 依赖 `host/src/blade_agent/host/tool_host/skill.py` 中现有 skill 发现与执行辅助逻辑
- 依赖 `host/src/blade_agent/host/tool_host/langchain.py` 对 skill tool 的统一执行适配
- 依赖 `host/src/blade_agent/host/tool_host/registry.py` 与 `ToolCallContext.tool_registry` 提供 loop-local 动态扩展能力
- 依赖 `core/src/blade_agent/core/runtime/loop.py` 在每轮模型请求前重新获取当前工具列表
- 依赖 `host/src/blade_agent/host/sessions/compaction/*`、`host/src/blade_agent/host/autotune.py` 等下游逻辑继续识别 skill-origin 工具
