# 技术设计

> **2026-09 更新：「关」不再是普通档位**
>
> 本文档早期把 `off` 定义为 `thinking_level_map` 里的普通键，并明确要求
> 「`off` 与其他档位遵循同一规则，不再拥有独立开关语义」。实施后发现问题：
> 各方言关闭思考发出的**根本不是同一个请求**，而映射表无法表达这个区别。
>
> - `deepseek_thinking` / `zai_thinking` 发 `thinking.type=disabled`，是**真关**；
> - `openai_reasoning_effort` / `openrouter_reasoning` 只能发 `effort=none`，
>   接口仍开着，服务端可以合法地继续输出思考；
> - `none` 方言**没有任何可发送的开关**，关闭与否完全不可控。
>
> 三者都写成 `off`，导致管理页无法回答「这个『关』到底关了什么」，也无法
> 判断「关了还在思考」是服务端行为还是我们没关。同时 `_reasoning_decision`
> 把 `off` 当普通档位查表，映射里没有 `off` 就报「不支持该档位」，
> 使关闭通路在整个平台上不可达。
>
> 现在 `off` 恢复为**开关语义**，由 `OpenAICompat.off_mode` 表达关闭方式：
> `disable` / `effort_none` / `omit` / `unsupported`。`off` 不再参与
> `thinking_level_map` 的查表，也不再用 `off: null` 表达「不支持关闭」——
> 那个写法在新实现下会继续报错，应改用 `off_mode="unsupported"`。
>
> 下文凡与本节冲突的表述，以本节为准。

## 设计目标

本设计在现有模型方言、运行时参数、自动探针和历史自愈能力之上，完成以下改造：

1. 从「单一模型服务 + 多模型」升级为「多 Provider + 多模型路由」
2. 按 v3.1 原型实现左侧模型导航、中间参数设置、右侧最终结果的三栏页面
3. 让右侧请求预览与真实用户请求共用同一个请求编译器
4. 按 v2 原型展示后端真实自动检测进度，并支持逐项审核和应用建议
5. 保存配置后立即刷新 Engine 中的模型路由，不重启 Server、不隐式发送计费请求

本轮仍只处理 OpenAI Chat Completions 协议内的差异，不引入统一消息 IR，也不新增 Anthropic Messages 或 OpenAI Responses 原生协议。

## 术语

| 名称 | 含义 |
|---|---|
| Provider | 一个可独立连接的模型服务，拥有自己的地址、请求头、凭据方式和模型目录 |
| 模型配置 ID | Blade 内部唯一标识，用于默认模型、用户选择、会话保存和运行时路由 |
| Provider 模型 ID | Provider `/models` 返回并最终写入请求体 `model` 的原始值 |
| 有效配置 | Provider 默认值、方言默认值和模型覆盖合并后的完整配置 |
| 请求预览 | 使用当前草稿生成的脱敏最终请求，不访问 Provider |
| 检测运行 | 一次包含九项能力验证的后台任务，只有管理员明确发起时才触网 |

## 架构概览

```text
ProviderSpec                 ModelSpec
地址 · 请求头 · 凭据策略      模型配置 ID · Provider 模型 ID · 能力 · 请求参数
           \                 /
            \               /
             ModelRoute / LLMProfile
                       ↓
              resolve_dialect
                       ↓
        prepare_messages_for_request
                       ↓
              repair_messages
                       ↓
            build_request_payload
                       ↓
        OpenAI Chat Completions transport
```

```mermaid
flowchart TD
    A[管理员编辑 Provider 或模型] --> B[RuntimeModelSettingsStore]
    B --> C[ModelCatalogService 刷新目录]
    B --> D[Engine.apply_model_routes]
    D --> E[按 model_config_id 建立 LLMProfile]
    U[用户选择模型配置 ID] --> S[会话保存 model_config_id]
    S --> R[resolve_model_profile]
    R --> E
    E --> F[resolve_dialect]
    F --> G[prepare_messages_for_request]
    G --> H[repair_messages]
    H --> I[build_request_payload]
    I --> J[Provider 请求]
    P[右侧请求预览] --> K[build_preview_profile]
    K --> I
    F -.决策依据.-> L[调试日志和请求预览]
    H -.修复记录.-> L
```

关键约束：请求预览和真实请求只能在「选择 Profile」之前有不同入口；从方言解析到最终请求体构造必须共用代码。

## 持久化模型

### RuntimeModelSettings

现有 `RuntimeModelSettings.service_config` 单例改为显式的 Provider 与模型集合：

```python
@dataclass(frozen=True, slots=True)
class RuntimeModelSettings:
    schema_version: int
    credential_policy: CredentialPolicy
    default_model_config_id: str | None
    providers: tuple[RuntimeProviderSpec, ...]
    models: tuple[RuntimeModelSpec, ...]
```

### RuntimeProviderSpec

```python
@dataclass(frozen=True, slots=True)
class RuntimeProviderSpec:
    id: str
    name: str
    base_url: str
    auth_mode: ProviderAuthMode
    api_key_ref: str | None
    headers: dict[str, str]
    default_dialect: str
    enabled: bool
    last_synced_at: str | None
    last_sync_error: str | None
```

`ProviderAuthMode` 支持：

- `current_user`：使用会话所属用户的 PAT，并添加 `X-User-ID`
- `fixed_key`：解析 Provider 的平台密钥引用
- `user_byok`：读取当前用户为该 Provider 保存的密钥
- `none`：不发送 Authorization

页面顶部「调用凭据」编辑平台默认策略和是否允许 BYOK；Provider 可选择继承平台策略或显式覆盖。密钥只保存为密钥引用或进入现有安全存储，不进入普通配置 JSON。

### RuntimeModelSpec

```python
@dataclass(frozen=True, slots=True)
class RuntimeModelSpec:
    config_id: str
    provider_id: str
    model_id: str
    display_name: str
    enabled: bool
    context_window: int | None
    input_modalities: tuple[str, ...]
    supports_reasoning: bool
    dialect: str | None
    default_thinking_level: str | None
    thinking_level_map: dict[str, str | None] | None
    max_tokens: int | None
    max_tokens_field: str | None
    temperature: float | None
    top_p: float | None
    tool_choice: str
    extra_body: dict[str, Any]
    compatibility_overrides: dict[str, bool]
    probed_at: str | None
    probe_summary: str | None
    chat_availability: Literal["unknown", "available", "unsupported", "unhealthy"]
    chat_availability_reason: str | None
    disabled_by: Literal["admin", "system"] | None
    disabled_reason: str | None
    disabled_at: str | None
    consecutive_chat_failures: int
    last_probe_at: str | None
```

`config_id` 使用不可变的内部 ID，例如 `mdl_<ulid>`。`provider_id + model_id` 在当前配置中唯一，但不会直接作为会话标识或 URL 路径参数，避免模型 ID 中的 `/`、`:` 等字符污染路由。

Provider 目录刷新时：

- 已存在的 `provider_id + model_id` 保留原 `config_id` 和本地设置
- 新模型创建新的 `config_id`，默认启用
- Provider 暂时不再返回的模型标记为目录缺失，不立即删除本地配置
- 删除操作只由管理员明确触发

项目未发布，不保留旧的单服务 JSON 兼容层。`schema_version=2` 为唯一有效格式；开发环境中的旧配置按启动配置重新建立一个默认 Provider。

## 模型身份与运行时路由

### 分离内部选择标识和请求模型 ID

现有链路把一个字符串同时用于「用户选择」「Profile 查找」和请求体 `model`，无法区分不同 Provider 下的同名模型。本次拆分为：

- `model_config_id`：Blade 内部路由键
- `LLMProfile.model`：Provider 模型 ID

`LLMRequestConfig` 使用 `model_config_id`，不再把用户选择值直接覆盖到 `LLMProfile.model`。Engine 保存：

```python
_model_profiles: dict[str, LLMProfile]  # key = model_config_id
_model_configs: dict[str, EngineConfig]
```

`resolve_model_profile(model_config_id)` 返回包含以下信息的 Profile：

- Provider 模型 ID
- Provider Base URL
- Provider 鉴权方式与密钥引用
- Provider 公共请求头
- 模型能力、方言和请求默认值

普通用户 `/api/config/models` 只返回 `enabled=true` 且 `chat_availability=available` 的模型，返回 `config_id` 作为 `ModelOption.id`，同时返回显示名称、Provider 名称、输入能力和已验证的思考档位。模型选择器使用 Provider 名称区分重名模型。`unknown`、`unsupported` 和 `unhealthy` 模型只在管理员模型服务界面展示。确认 `unsupported` 后，系统自动将模型 `enabled` 设为 `false`，并记录禁用来源和原因；临时错误导致的 `unhealthy` 不因单次失败改写管理员状态。

### 默认模型与会话

平台默认模型、会话配置、Mode 覆盖和 `chat:send` 的模型覆盖统一保存 `model_config_id`。请求构造时才解析为 Provider 模型 ID。普通用户的思考偏好单独保存为按模型路由隔离的映射：

```json
{
  "<model_config_id>": "<thinking_level>"
}
```

偏好值是统一思考档位 key，例如 `low/medium/high`；请求编译时才通过当前模型的 `thinking_level_map` 转换为 Provider effort。模型配置 ID 是映射键，避免两个 Provider 使用相同原始模型 ID 时互相覆盖。偏好只影响当前用户，不修改管理员模型配置。

用户偏好沿用用户偏好存储，使用独立 key `llm.model_thinking_preferences` 保存 JSON 对象。读取和保存接口只接受当前用户身份，并在写入时校验模型存在、档位对应的 `thinking_level_map` 值不为 `null`。

`admin_default_model_id` 是业务上的平台默认值，决定新会话默认模型。`active_provider_id` 只保留为旧单 Provider 顶层连接字段的兼容锚点，不应该成为不可删除的业务实体。删除 active Provider 时，如果平台默认模型属于其他 Provider，系统自动将 active Provider、顶层 `service_config` 和 `auth_mode` 一起切换到该 Provider。平台默认模型所属 Provider 必须先更换默认模型才能删除；系统始终至少保留一个 Provider。

### 模型启用与 Chat 状态

`enabled` 是最终启用状态，`chat_availability` 是系统判断的即时聊天能力。状态转换规则如下：

| 事件 | enabled | chat_availability | 后续动作 |
|---|---:|---|---|
| 首次同步或手动新增模型 | `false` | `unknown` | 管理员运行自动检测 |
| 明确 Batch-only 或没有 Chat endpoint | `false` | `unsupported` | 系统记录 `disabled_by=system` 和原因 |
| Chat 与流式检测成功 | 保持原值 | `available` | 管理员可以启用 |
| 自动检测或真实聊天在有限重试后仍为空响应 | 保持原值 | `unhealthy` | 立即从用户列表隔离，展示原因并允许管理员重新检测 |
| 稳定的非临时失败证据，或相同配置连续 3 次 Chat 探针失败 | `false` | `unhealthy` | 系统自动禁用并记录原因 |
| 管理员手动禁用 | `false` | 保持原值 | `disabled_by=admin`，检测成功也不自动启用 |

成功探针将 `consecutive_chat_failures` 清零；请求体、Provider 地址、路由顺序、鉴权方式或影响 Chat 能力的模型参数发生变化时，旧检测结论失效，模型回到 `enabled=false`、`chat_availability=unknown`，等待重新检测。

管理员界面不能仅根据 `probed_at` 显示成功状态。列表、详情和启用开关统一按以下规则展示；页面打开期间定时刷新运行状态，系统隔离模型后必须把列表和详情开关同步显示为关闭，不能出现“开着但不可点击”：

| 条件 | 管理员提示 | 成功勾号 | 可启用 |
|---|---|---:|---:|
| `unknown` 且无 `probed_at` | 等待自动检测 | 否 | 否 |
| `unknown` 且有 `probed_at` | 检测未通过，请检查模型配置 | 否 | 否 |
| `available` 且有 `probed_at`、未启用 | 检测通过，可启用 | 是 | 是 |
| `unsupported` | 不能用于即时对话或具体禁用原因 | 否 | 否 |
| `unhealthy` | 当前暂不可用，请重新检测 | 否 | 否 |

`probed_at` 只表示检测运行过，不代表检测通过。成功勾号必须同时满足 `probed_at != null` 和 `chat_availability=available`。

基础回复探针与真实聊天共享同一“可用输出”契约：SSE 必须正常结束，并且至少出现非空文本内容或工具调用。仅收到 `[DONE]`、`finish_reason`、usage 或 reasoning 不构成可用回复，因为真实聊天同样会把它判为空响应。真实聊天完成内部有限重试后仍为空时（Provider 明确返回空流异常的路径还会先尝试现有非流式降级），`RuntimeLLMClient` 通过 Engine 的无状态回调通知 Server；Server 持久化 `chat_availability=unhealthy`、失败原因和累计次数，同时设置 `enabled=false`、`disabled_by=system` 并重新应用模型目录。管理员重新检测成功后只恢复为“可启用”，不能自动开启。

输入框状态标签只表示当前启用的附加思考强度。`off` 表示没有附加思考模式，因此聊天输入框和首页输入框均不显示“思考 · 关”；档位选择器仍保留“关”供用户切换。

Provider 目录刷新对已有模型执行合并而不是重建：保留管理员状态和本地配置；新模型默认禁用；目录暂时不可读时保留原状态；只有确定的能力证据或达到连续失败阈值才能触发自动禁用。

Provider 的目录健康状态按连接隔离。保存模型、应用检测结果、设置默认模型或修改单个 Provider 时，请求携带本次必须成功的 Provider ID 集合；目录服务只允许这些 Provider 发起网络刷新，其他 Provider 只读取已有快照。只有目标 Provider 的目录为 `stale` 或 `incomplete` 时才阻止操作，并在错误中显示该 Provider 名称。离线的本地 Provider 不得阻止 OpenRouter 等其他 Provider 的保存和检测应用；“刷新全部”仍逐个检查全部 Provider。

本项目未发布，不对旧会话中的裸模型 ID 增加兼容查找；测试数据和本地开发会话可以重建。

## 请求参数编译

### 方言解析

`resolve_dialect()` 保持请求路径唯一入口，优先级调整为：

1. 模型显式选择
2. Provider 默认方言
3. 服务指纹、Base URL 和模型名规则表
4. 保守默认

方言表继续提供默认思考字段、回复上限字段、工具兼容能力、工具调用 ID 限制和历史回放规则。

### 思考档位映射

统一显示键保持为 `off/minimal/low/medium/high/xhigh/max`，但用户界面不再提供独立的“关闭思考”开关。思考能力统一由一个下拉选择表达。

> 以下规则中涉及 `off` 的条目已按文首更新修正：`off` 是开关语义，不是普通档位。

模型配置使用 `thinking_level_map: dict[str, str | None]`。注意它表达的是**开启状态下各档位的映射**，`off` 不在此表内（由 `off_mode` 表达）：

```json
{
  "minimal": null,
  "low": "low",
  "medium": "medium",
  "high": "high",
  "xhigh": null,
  "max": null
}
```

规则如下：

1. 下拉选项来自模型当前生效的 `thinking_level_map`，只有值不为 `null` 的键才展示。`off` **不适用**这条规则：它由方言的 `off_mode` 决定是否可选，不看映射表（详见文首更新）。
2. 显示名称使用业务语言（如“低”“中”“高”），请求值使用映射后的 Provider effort。
3. 方言默认映射只用于管理员首次配置和生成检测候选，不直接作为已验证的用户选项。检测通过并进入普通用户目录的思考模型必须保存完整模型级映射；已有模型级映射时不得再用方言默认值补回其中为 `null` 的档位。
   如果自动检测曾保守地判定思考格式为 `none`，管理员后来手动开启思考并保存至少一个非 `null` 的模型级映射，则人工配置覆盖旧检测结论。已选择方言时按该方言发送；未知代理仍为通用方言时，使用 OpenAI `reasoning_effort` 作为人工 effort 映射的默认承载格式。
4. `null` 表示该模型明确不支持该档位，不表示“关闭后使用默认值”。
   管理表单在提交前将空字符串和大小写不敏感的字符串 `null` 统一归一化为 JSON `null`，服务端输入校验再次执行相同归一化。
5. 用户偏好保存统一档位 key，并以 `model_config_id` 隔离；加载偏好时如果档位不再存在于当前映射或映射值为 `null`，回退到 `default_thinking_level`。
6. 支持关闭思考时由方言的 `off_mode` 决定请求形状，不再用映射值表达：`disable` 发送明确关闭开关，`effort_none` 发送最低强度，`omit` 不发送任何字段，`unsupported` 不提供关闭选项。请求编译器只对非 `off` 档位校验映射值不为 `null`；`off` 不做查表，因此旧配置里缺失或为 `null` 的 `off` 键不会再造成报错。
7. 如果映射没有任何可用值，模型仍按基础文本聊天探针的结论进入普通用户模型列表，但不展示思考档位；思考能力和档位配置不得改变模型的文本聊天资格。
8. `verified_thinking_levels` 不再单独维护第二份真相，而是始终由 `thinking_level_map` 中值不为 `null` 的键按标准顺序派生。

例如，支持关闭、低和高三档的模型配置为：

```json
{
  "minimal": null,
  "low": "low",
  "medium": null,
  "high": "high",
  "xhigh": null,
  "max": null
}
```

用户只看到“关、低、高”（“关”是否可选由方言 `off_mode` 决定）。强制思考且支持低、中、高、超高的模型配置为：

```json
{
  "minimal": null,
  "low": "low",
  "medium": "medium",
  "high": "high",
  "xhigh": "xhigh",
  "max": null
}
```

用户只看到“低、中、高、超高”。内部标准键使用 `medium`，界面显示“中”。

### 思考档位自动检测

思考格式验证成功后，探针继续在同一个 Provider 路由、相同模型和真实流式聊天条件下验证 `off/minimal/low/medium/high/xhigh/max`：

1. 对开启档位，请求成功且 SSE 正常结束即可证明该档位可用于聊天；响应中是否实际出现推理内容作为独立效果证据记录。自适应思考模型本次没有输出可观察推理，不等价于 effort 参数不受支持。
2. 对 `off`，只有请求成功、SSE 正常结束且响应中不再出现推理内容，才认为关闭有效。检测结果写入 `off_mode`：能真正去掉推理的记为 `disable`（若方言只有 effort 旋钮则记 `effort_none` 并标注“可能仍有思考”），参数被接受但推理仍出现的记 `unsupported`。检测不再写 `off: "none"` 这类映射键。
3. 方言没有候选值或服务明确以稳定 HTTP 400/422 拒绝档位参数时保存为 `null`；鉴权、路由和临时状态错误不能据此删除档位。
4. 限流、超时、5xx、HTTP 200 空流或流未正常结束属于临时或无法归因的失败。探针重试一次；仍失败时在证据中记为 `inconclusive`，但完整模型级映射保存为 `null`。方言候选值只保留在检测证据中，不能成为用户可选档位。
5. 宽松后端的成功响应只能证明请求可完成，不能证明不同 effort 具有不同实际深度。报告应把这种档位标为可用，同时明确展示 `reasoning_returned=false` 的效果限制。
6. 档位请求最多 3 个并发，使用较小回复上限；报告展示每档的 Provider 值、`request_completed`、`reasoning_returned`、重试次数、状态、原因和响应摘要。
7. 探针生成包含全部标准键的完整映射。管理员勾选并应用建议后，完整映射先同步到模型表单草稿；配置 JSON 和请求预览以已保存配置为基线展示差异。管理员点击页面顶部“保存”时，模型配置、检测摘要和 Chat 状态在同一保存流程中持久化。
8. 自动检测只生成请求参数建议，不绕过管理员确认；Chat 能力状态仍按独立规则自动更新。

### OpenRouter 签名推理块回放

OpenRouter 的 `reasoning_details` 是 Provider 返回的可回放协议数据。Anthropic 格式的一个 detail 可能在流式响应中分多次到达：正文与签名具有相同的整数 `index`，但分别携带 `text` 和 `signature`。客户端不能把每个 SSE delta 当成独立 detail 保存。

接收和回放规则如下：

1. 流式接收器按 `index` 聚合同一 detail，保持 detail 首次出现的顺序。
2. `text`、`summary`、`data` 和 `signature` 是可能分片的负载字段；不同片段按到达顺序合并。`type`、`format`、`index` 等元数据取首次有效值。
3. 没有整数 `index` 的 detail 缺少可靠身份，不做猜测性合并，按原顺序保留。
4. 历史发送前复用同一聚合函数，修复旧版本已经拆开保存的同索引片段。
5. 完整 detail 通过 `_reasoning_details` 内部字段保存，请求时只转换回 `reasoning_details`；可读 `_reasoning` 只用于界面展示，不参与签名构造。
6. 非流式响应中的完整 detail 数组直接保存。任何路径都不得解析、伪造或根据正文重算 Provider 签名。

Socket `chat:send.reasoning_level` 与 `REASONING_LEVELS` 使用同一组标准键，包括 `off`。模型是否向用户展示 `off` 由方言 `off_mode` 决定（`omit` / `unsupported` 不展示，详见文首更新）；Socket 接受该键不代表所有模型都支持关闭，请求编译器仍执行方言能力校验。

### 工具选择

现有 `send_tool_choice: bool | None` 改为：

| 值 | 最终行为 |
|---|---|
| `omit` | 不发送 `tool_choice` |
| `auto` | 发送 `tool_choice: "auto"` |
| `required` | 发送 `tool_choice: "required"` |
| `none` | 发送 `tool_choice: "none"` |

如果方言不支持所选值，保存前返回校验错误，不静默改写。

### 合并优先级

最终请求体按以下顺序生成，后者覆盖前者：

1. 管理员的 `extra_body`
2. 方言生成的思考和兼容字段
3. 结构化表单字段
4. 系统必需字段：`model`、`messages`、`stream`、`tools`

因此结构化表单和系统字段始终优先。`extra_body` 中与更高优先级字段冲突的键会记录为预览警告，页面明确提示最终采用值。

请求头按以下顺序生成：

1. Provider 公共请求头
2. 认证头
3. 应用身份、用户身份、会话亲和性和追踪相关头

Provider 不允许覆盖 `Authorization`、`X-User-ID` 和系统维护的会话亲和性字段。

### 单一请求编译器

从现有 `_build_request_kwargs()` 提取公开的纯函数 `build_request_payload(profile, messages, tools)`，返回：

```python
@dataclass(frozen=True, slots=True)
class CompiledModelRequest:
    url: str
    headers: dict[str, str]
    body: dict[str, Any]
    decision_trace: dict[str, Any]
    repairs: tuple[Repair, ...]
    warnings: tuple[str, ...]
```

真实请求和右侧预览都使用该结构。Transport 只负责发送 `CompiledModelRequest`，不再二次拼装业务参数。

## 页面设计

### 组件拆分

现有 `ModelConfigPanel.tsx` 拆分为：

```text
ModelServicePage
└── ModelConfigWorkspace
    ├── ModelConfigHeader
    │   ├── DefaultModelPicker
    │   └── CredentialPolicyDrawer
    ├── ProviderModelTree
    │   └── ProviderDrawer
    ├── ModelSettingsEditor
    │   ├── ModelBasicSettings
    │   ├── ModelRequestSettings
    │   ├── ModelCompatibilitySettings
    │   └── ProbeSuggestionReview
    ├── ModelResultInspector
    │   ├── EffectiveConfigView
    │   └── RequestPreviewView
    └── ProbeProgressDialog
```

页面宽度大于 1120px 时使用三栏布局，并在左/中、 中/右之间提供可拖动分隔线：左栏默认 `304px`、限制为 `240–460px`，右栏默认 `340px`、限制为 `280–560px`，中栏占用剩余空间；分隔线同时支持左右方向键。1120px 以下保留左侧与中间区域，把结果区放到下方；760px 以下改为单栏，目录区限制高度，操作区允许换行，所有长标题和状态使用收缩或截断，禁止文字叠放。最终实现使用现有设计系统变量，不复制原型中的 Tailwind Play CDN 或外部资源。

模型详情的“基本信息 / 思考与请求 / 兼容设置”使用表格式页签：页签区域共享一条浅灰底边，选中项用覆盖底边的蓝色横条标识，未选中项只通过文字颜色区分，不为每项绘制独立短条。

模型服务页顶部栏压缩为 48px 单行布局；Provider 编辑抽屉从顶部栏下方开始，不能被全局栏遮挡。Provider 删除确认框不再通过页面根节点之外的 Portal 展示，而是在模型服务页当前层级内创建模态遮罩。遮罩保留当前页面作为背景并阻断所有外部指针与键盘操作；删除确认期间禁用 Escape 关闭，只允许使用“取消”和“确认删除”完成交互。

### 草稿状态

页面维护：

- 服务端已保存快照
- 当前 Provider/模型草稿
- 草稿修订号
- 当前选择的模型配置 ID
- 检测建议临时覆盖

切换模型时如果草稿有修改，弹出「保存修改 / 放弃修改 / 继续编辑」。Provider 同步或查询刷新不得覆盖未保存草稿。

### 最终结果区

前端在草稿变化后防抖调用 `POST /request-preview`：

- 请求携带完整模型草稿和草稿修订号
- 新请求发出时取消旧请求
- 响应修订号与当前草稿不一致时丢弃响应
- 「配置 JSON」展示后端返回的 `effective_config`
- 「请求预览」展示脱敏后的 URL、请求头、请求体、构造依据和冲突警告

这样可以实时更新，又不会在前端复制方言和参数合并规则。

## 自动检测

### 后台检测运行

现有 `POST /probe-suite` 是长时间同步请求，无法展示真实步骤。本次增加 `ProbeRunRegistry`：

```python
@dataclass(slots=True)
class ProbeRunState:
    id: str
    model_config_id: str
    status: Literal["queued", "running", "completed", "failed"]
    current_step: int
    total_steps: int
    current_title: str
    completed_results: list[ProbeResult]
    report: ProbeReport | None
    error: str | None
```

`ModelProbeRunner` 接受异步进度回调，在每项开始和结束时更新状态。前端每 500ms 查询一次运行状态；弹窗进度完全来自后端状态，不使用计时器模拟。

检测运行保存在 Server 内存中并设置过期时间。Server 重启后运行丢失，前端显示「检测已中断，请重新检测」；检测报告只有在管理员应用后才持久化。

### 九项检测

1. 连接与访问权限
2. 未知参数处理方式
3. 基础回复能力
4. 回复长度设置
5. 工具调用
6. 思考开启格式
7. 思考关闭验证
8. 工具结果续轮
9. 图片输入

宽松后端仍通过实际响应效果判断，不以 HTTP 200 作为参数生效证据。基础回复能力只有在流正常结束且出现文本或工具调用时才通过；仅有结束事件、用量或推理内容视为空响应。思考格式仍必须通过「开启出现、关闭消失」证明控制力。

会话和用户偏好保存 `model_config_id`，但图片能力判断必须在 Engine 解析路由后使用 `LLMProfile.model` 中的 Provider 真实模型 ID。若请求模型等于 `LLMProfile.config_id`，多模态策略只把思考档位、鉴权等请求覆盖合入 profile，不得用 `provider::model` 覆盖真实模型 ID 或清除已经解析的能力结论。

### 建议审核

探针报告生成结构化 `ProbeSuggestion`：

```python
@dataclass(frozen=True, slots=True)
class ProbeSuggestion:
    id: str
    field: str
    before: Any
    after: Any
    probe_id: str
    evidence: str
```

服务端只为白名单字段生成建议，并保存建议原值。应用接口只接受 `run_id + suggestion_ids`，由服务端从原报告取值，避免客户端提交任意配置值。如果模型在检测后已被其他人修改，应用前比较原值并返回冲突，要求重新检测或重新确认。

## Provider 凭据

目录刷新、连接测试、自动检测和真实请求统一通过 `resolve_provider_credential()` 选择凭据：

```mermaid
flowchart TD
    A[Provider 鉴权方式] --> B{模式}
    B -->|current_user| C[当前用户 PAT + X-User-ID]
    B -->|fixed_key| D[平台密钥引用]
    B -->|user_byok| E[当前用户的 Provider 密钥]
    B -->|none| F[不发送 Authorization]
```

请求预览不读取真实密钥，只根据模式生成固定掩码。日志捕获继续在 Provider 请求前移除 Authorization。

自动检测的每个步骤由公共 HTTP 传输层记录真实交换：请求包含方法、最终 URL、脱敏后的最终请求头和完整请求体；响应包含状态码、响应头及完整响应体。一个步骤包含多次对照请求时按发送顺序保存请求/响应对。管理页面将请求转换为可供外部工具复现的 cURL，其中 `Authorization` 使用 `Bearer {{API_KEY}}`，其他敏感请求头使用对应变量占位符；复制响应时保留服务实际返回内容。

保存 Provider 或模型设置只更新配置和 Engine Profile，不调用 chat completions。`/models` 同步、连接测试和自动检测均由管理员明确按钮触发，其中只有连接测试和自动检测可能产生模型调用费用。

## API 设计

### 配置与目录

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/admin/model-config` | 返回 Provider、模型、默认模型、凭据策略和方言选项 |
| PUT | `/api/admin/model-config/credential-policy` | 更新平台凭据默认策略和 BYOK 开关 |
| POST | `/api/admin/model-config/providers` | 新增 Provider |
| PUT | `/api/admin/model-config/providers/{provider_id}` | 更新 Provider |
| DELETE | `/api/admin/model-config/providers/{provider_id}` | 删除 Provider 及其模型配置 |
| POST | `/api/admin/model-config/providers/{provider_id}/sync` | 刷新一个 Provider 的模型目录 |
| POST | `/api/admin/model-config/providers/sync-all` | 刷新全部 Provider 的模型目录 |
| PUT | `/api/admin/model-config/models/{config_id}` | 更新模型能力、启用状态和请求参数 |
| PUT | `/api/admin/model-config/default` | 设置默认模型配置 ID |
| POST | `/api/admin/model-config/request-preview` | 使用草稿构造有效配置和脱敏请求，不触网 |
| GET | `/api/user/model-thinking-preferences` | 返回当前用户按 `model_config_id` 保存的统一思考档位 |
| PUT | `/api/user/model-thinking-preferences/{model_config_id}` | 保存当前用户对一个模型的统一思考档位，并校验模型当前能力 |

### 自动检测

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/admin/model-config/probe-runs` | 创建检测运行并返回运行 ID |
| GET | `/api/admin/model-config/probe-runs/{run_id}` | 返回真实检测进度或最终报告 |
| POST | `/api/admin/model-config/probe-runs/{run_id}/apply` | 应用所选建议 ID |

全部接口要求管理员权限。普通用户只通过 `/api/config/models` 获取已启用模型，通过现有聊天接口提交 `model_config_id`。

## 并发与一致性

- Provider 和模型响应增加 `revision`，保存时使用乐观并发控制
- 草稿预览携带草稿修订号，防止慢响应覆盖新表单
- 检测报告绑定 `model_config_id + model_revision`
- 应用检测建议时检查模型修订号和每个建议的原值
- `Engine.apply_model_routes()` 在锁内一次替换完整路由映射，避免请求看到半更新状态
- 删除或停用当前默认模型时要求先选择新的默认模型

## 数据库与配置存储

- `RuntimeModelSettingsStore` 继续使用平台偏好存储，但值升级为 `schema_version=2` 的多 Provider JSON
- 用户 BYOK 按 `user_id + provider_id` 存储，只保存密文或安全引用
- `llm_payloads.decision_trace_json` 继续保存方言决策、有效参数、Provider ID、模型配置 ID和历史修复项
- Provider 密钥、用户 PAT 和 BYOK 不写入 `decision_trace_json`

## 测试策略

### Host 与 Core

- 同名模型在两个 Provider 下生成不同 Profile，并发送到各自 URL
- `model_config_id` 不进入 Provider 请求体，`model` 使用原始模型 ID
- 方言、思考映射、工具选择和参数合并快照
- `extra_body` 冲突时结构化字段优先并生成警告
- 请求预览与真实请求编译结果一致
- 历史自愈和跨方言回放回归测试

### Server

- Provider CRUD、单个同步、全部同步和目录缺失处理
- 多 Provider 配置持久化往返
- 默认模型、停用模型和删除保护
- 不同凭据模式及密钥脱敏
- 保存配置不产生模型调用
- 检测运行真实进度、提前失败、过期和并发冲突
- 只应用勾选的建议
- 草稿预览不触网且返回完整有效配置

### Web

- 三栏布局和窄屏结果区下移
- Provider 树搜索、展开、启停和重名模型展示
- 未保存修改保护
- 三个设置页签与字段校验
- 草稿预览防抖、取消旧请求和修订号防乱序
- 检测进度弹窗按后端状态更新
- 建议勾选、忽略、应用和右侧结果联动

### 端到端

准备两个测试 Provider，并让它们都返回相同模型 ID：

1. 管理员分别配置不同地址、请求头和请求参数
2. 普通用户先后选择两个模型配置
3. 捕获两次真实请求
4. 断言 URL、鉴权模式、Provider 请求头和请求参数分别正确
5. 断言右侧预览与对应真实请求一致

## 安全考虑

- 所有管理接口继续使用 `_require_admin`
- Provider URL 只允许 HTTP/HTTPS，并沿用服务端内网访问安全策略
- 请求预览、配置 JSON、检测报告和日志统一使用密钥脱敏器
- Provider 公共请求头禁止覆盖认证、用户身份和系统会话头
- 自动检测原始响应经过大小限制和敏感字段裁剪后才返回页面
- `extra_body` 仅管理员可写，保留 JSON 深度和大小限制
- 检测运行按管理员隔离，其他管理员不能读取或应用不属于自己的临时运行

## 不在本轮范围

- Anthropic Messages、OpenAI Responses 等原生协议
- 统一跨协议消息 IR
- Provider 负载均衡、自动故障转移和按价格路由
- 自动批量检测 Provider 下所有模型
- 为旧的单 Provider 配置和旧会话模型 ID 增加兼容层
