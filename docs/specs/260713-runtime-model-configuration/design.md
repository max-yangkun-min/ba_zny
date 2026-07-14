# 技术设计

## 架构概览

新增一个进程内的模型配置管理器，负责提供不可变配置快照，并将管理员保存的配置持久化到平台数据库。Engine 不再把启动时的模型参数视为永久常量，而是通过受控的热更新方法替换模型请求客户端及所有依赖模型能力的运行时引用。

```mermaid
flowchart LR
    A[设置 - 高级] --> K[独立模型服务页面]
    K -->|管理员鉴权| B[/api/admin/model-config]
    K -->|识别上下文| L[/detect-context-window]
    K -->|测试表单配置| M[/test]
    B --> C[RuntimeModelConfigStore]
    C --> D[(平台数据库)]
    B --> E[Engine.apply_model_config]
    E --> F[LLM Client]
    E --> G[ChatOrchestrator]
    E --> H[Compactor / SessionManager]
    I[普通用户会话] --> G
    G --> F
    J[/api/config/models] --> C
```

## 配置模型

页面和管理 API 将运行时配置分为两个业务对象；Engine 内部仍可使用扁平不可变快照，避免把供应商连接概念混入模型能力界面。

### 模型供应商

| 字段 | 含义 | 校验 |
| --- | --- | --- |
| `base_url` | OpenAI 兼容服务地址 | `http` 或 `https` 地址，去除末尾 `/` |
| `api_key` | 服务密钥 | 写入时可省略以保留旧值；读取时永不返回明文 |
| `thinking_request_format` | 思考开关在请求中的写入格式 | 受支持的格式枚举；默认 `auto` |

### 默认模型

| 字段 | 含义 | 校验 |
| --- | --- | --- |
| `id` | 默认模型 ID | 非空，去除首尾空格 |
| `context_window` | 上下文窗口 token 数 | 必须是正整数；自动识别成功后写入实际数值 |
| `supports_vision` | 是否支持图片理解 | 布尔值 |

管理端不再读写 `enable_thinking`。该值不属于供应商连接或模型静态能力，用户是否开启思考由用户/会话偏好决定。

启动环境变量仍作为初始配置和未保存状态下的回退来源。首次保存后，以数据库中的运行时配置为准。

## 思考接口调研

思考开关不是 OpenAI 兼容接口中的统一字段。调研 pi 的兼容层和各供应商文档后，采用“统一用户意图 + 可覆盖的请求格式”设计：普通用户只产生开启/关闭布尔值，兼容层负责转换；管理员可选择自动识别，也可覆盖错误或未知的识别结果。

| 接口类型 | 开启请求 | 关闭请求 | 依据 |
| --- | --- | --- | --- |
| OpenAI | `reasoning_effort: "medium"` | `reasoning_effort: "none"` | [OpenAI 兼容实现（pi）](https://github.com/earendil-works/pi/blob/main/packages/ai/src/api/openai-completions.ts) |
| OpenRouter | `reasoning: {effort: "medium"}` | `reasoning: {effort: "none"}` | [OpenRouter Reasoning Tokens](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens) |
| DeepSeek | `thinking: {type: "enabled"}` | `thinking: {type: "disabled"}` | [DeepSeek Thinking Mode](https://api-docs.deepseek.com/guides/thinking_mode) |
| 智谱 Z.AI | `thinking: {type: "enabled", clear_thinking: false}` | `thinking: {type: "disabled"}` | [Z.AI Thinking](https://docs.z.ai/guides/capabilities/thinking) |
| Together | `reasoning: {enabled: true}` | `reasoning: {enabled: false}` | [Together Reasoning](https://docs.together.ai/docs/inference/chat/reasoning) |
| 通义千问 | `enable_thinking: true` | `enable_thinking: false` | [通义千问深度思考](https://help.aliyun.com/en/model-studio/deep-thinking) |
| SGLang/vLLM 模板 | `chat_template_kwargs.enable_thinking: true` | `chat_template_kwargs.enable_thinking: false` | [pi 模型兼容配置](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md) |

pi 的关键做法是将供应商探测结果放在兼容层中，同时允许 provider/model 配置覆盖 `thinkingFormat`。本项目沿用这个边界，但只开放当前产品需要的布尔开关，不把思考强度等供应商参数交给普通用户。

### 自动识别与管理员覆盖

1. 兼容层先根据后端、服务地址和模型名称识别供应商，并同时确定请求格式、响应字段和多轮回放规则。
2. `thinking_request_format=auto` 使用识别结果。
3. 管理员选择具体格式时，只覆盖请求字段的写入方式；响应解析和工具调用历史回放仍保留已识别供应商的规则。
4. `none` 表示不向服务发送思考开关，并通过公开模型配置告知前端隐藏用户开关。
5. 未识别的自建服务在 `auto` 下不猜测请求字段；管理员需要选择其兼容格式，避免向接口发送错误参数。

### 响应归一化与历史回放

- 兼容层从 `reasoning`、`reasoning_content`、`reasoning_text` 和兼容字段中提取可读文本，统一转换为前端思考内容事件。
- OpenRouter 的 `reasoning_details` 可能包含文本、摘要或加密块。系统保存原始数组；当没有普通文本字段时，仅从文本/摘要块提取可展示内容。
- 对工具调用后的下一轮请求，OpenRouter `reasoning_details` 必须保持原始顺序和内容回放；存在结构化块时不再同时构造 `reasoning` 或 `reasoning_content`，避免协议冲突。
- 智谱在启用 `clear_thinking: false` 时原样回放 `reasoning_content`；通义千问普通多轮对话不回放思考内容，但 DashScope 上明确要求保留思考内容的 Kimi 工具调用会单独启用该规则。

## 数据存储

复用现有平台级哨兵用户 `__platform__`，将完整配置集合 JSON 存放在 `user_preferences` 的专用键 `llm.runtime_config` 中。该键没有普通用户读取接口，只有新的管理员路由可访问。这样可同时兼容 SQLite 和 PostgreSQL，避免引入新的存储依赖或重复的数据库访问层。

配置集合结构如下：

```json
{
  "version": 2,
  "default_config_id": "配置 UUID",
  "configs": [
    {
      "id": "配置 UUID",
      "config": {
        "model": "模型 ID",
        "base_url": "供应商地址",
        "api_key": "可恢复密钥",
        "context_window": 262144,
        "supports_vision": true,
        "thinking_request_format": "auto"
      }
    }
  ]
}
```

模型 ID 在配置集合内唯一，作为普通用户选择模型后查找供应商配置的路由键；配置 UUID 只用于管理员编辑、默认配置和删除操作。

API Key 需要供 Server 发起请求，因此必须可恢复。读取 API 永不返回明文，前端只接收 `api_key_configured`。保存时未携带 `api_key` 表示保留，显式空字符串表示清除。

## 热更新流程

1. 管理员路由校验输入，并基于当前有效配置生成新的 `EngineConfig` 和 `LLMProfile`。
2. 配置存储先持久化有效配置。
3. `Engine.apply_model_config()` 在锁内替换当前配置快照、LLM 客户端、ChatOrchestrator 默认值、上下文压缩工厂及新会话默认模型。
4. 后续调用读取新对象；已进入 `complete()` 的调用保留其本地 profile 快照。
5. 清理模型能力缓存，确保 `/api/config/models` 使用新的地址和密钥重新发现模型。

多模型版本中，Engine 维护“模型 ID → 不可变 `LLMProfile`”映射。`RuntimeLLMClient` 在每次调用开始时根据 `LLMRequestConfig.model` 取得对应快照，然后完成整次请求。ChatOrchestrator、图片策略和压缩器使用同一个 profile resolver，避免模型请求已经切换供应商但上下文或图片能力仍读取默认模型。

## API 设计

### `GET /api/admin/model-config`

仅管理员。返回配置列表、默认配置 ID 和来源，不返回任何密钥明文。

### `POST /api/admin/model-config`

仅管理员。新建一条模型配置。请求使用 `provider` 和 `model` 两个对象。

### `PUT /api/admin/model-config/{config_id}`

仅管理员。更新指定模型配置，未提供新 API Key 时保留该配置原有密钥。

### `DELETE /api/admin/model-config/{config_id}`

仅管理员。删除指定配置；不允许删除唯一剩余配置。

### `PUT /api/admin/model-config/{config_id}/default`

仅管理员。将指定配置设为默认，并立即更新新会话默认模型。

### `POST /api/admin/model-config/detect-context-window`

仅管理员。使用当前表单中的供应商连接和模型 ID 强制刷新 `/models` 能力信息。成功时返回明确的上下文上限；无法连接、找不到模型或供应商未返回该能力时返回可理解的错误，不保存任何配置。

### `POST /api/admin/model-config/test`

仅管理员。使用当前表单中的供应商连接和模型 ID 发起最小非流式对话请求，验证地址、凭据和模型推理链路。测试不持久化、不热更新，并对上游错误做密钥脱敏。

### `POST /api/admin/model-config/candidates`

仅管理员。根据当前表单中的供应商地址、可选新密钥和可选配置 ID 读取供应商 `/models`。编辑已有配置且没有输入新密钥时，服务端复用该配置已保存的密钥。响应只返回模型 ID、供应商名称和模型数量，不返回连接凭据，也不修改配置。

### `GET /api/config/models`

保持普通用户可用，但改为从运行时配置管理器读取服务地址、密钥和能力开关。响应仍只包含默认模型和公开模型能力。

## 前端设计

“模型服务”不再是设置弹窗的一级页签。仅管理员可在“设置 - 高级”的工具区看到入口，点击后进入 `/settings/model-service` 独立页面。普通用户直接访问时返回聊天首页。

独立页面采用左侧配置导航和右侧编辑区。左侧“全局配置”使用下拉框选择新会话默认配置；左侧“模型配置”展示已保存配置列表、默认标识和“新建模型配置”按钮。切换列表只改变正在编辑的配置，不改变全局默认配置。窄屏下两部分改为上下排列。

右侧继续以两个卡片区分业务概念，不暴露环境变量名称：

**模型供应商**

- 服务地址
- API Key
- 思考接口格式（自动识别或显式供应商格式）

**模型能力**

- 模型名称：可自由输入，并通过候选列表展示当前服务 `/models` 返回的模型；选择候选不是必需步骤
- 上下文上限
- “自动识别”按钮和可见的成功/失败反馈
- 图片理解

页面底部提供“测试配置”和“保存并生效”。测试使用未保存的表单值，不修改运行时配置；保存成功后使模型列表查询失效。

## 多模型请求路由

```mermaid
flowchart LR
    U[用户选择模型] --> S[会话 model]
    S --> R[ModelProfileResolver]
    R --> P1[供应商 A / 模型 A]
    R --> P2[供应商 B / 模型 B]
    R --> P3[供应商 C / 模型 C]
    R --> L[LLM 请求]
    R --> V[图片能力]
    R --> C[上下文与压缩]
```

- `/api/config/models` 只投影已配置模型，并在每个模型选项上返回 `thinkingAvailable`。
- 前端根据当前解析后的模型选项决定是否显示思考开关，不再使用所有模型共享的布尔值。
- 未命中配置映射的内部模式覆盖仍回退默认 profile，以保留系统内部模型覆盖能力；用户可见模型只能来自已配置列表。

保存成功后提示“模型服务配置已生效”，并使模型列表查询失效，以便选择器重新加载。

候选模型查询由前端在服务地址或密钥停止变化一小段时间后触发，避免逐字符请求。新建配置使用当前输入的密钥；已有配置在表单密钥留空时由服务端复用已保存密钥。查询失败只在模型名称字段附近显示提示，不阻塞手动输入、测试或保存。

## 测试策略

1. 存储单元测试：环境回退、保存恢复、密钥保留和清除。
2. 路由测试：管理员成功、普通用户 403、密钥脱敏、输入校验。
3. Engine 单元测试：更新后 LLM profile、会话默认模型、ChatOrchestrator、上下文统计和压缩配置同步变化。
4. 模型列表测试：更新后使用新的 Base URL/API Key，并清除旧缓存。
5. 前端类型检查和 lint；组件测试或静态验证确保入口仅管理员可见、独立路由有权限保护且没有深度思考默认开关。
6. 兼容层参数化测试：覆盖所有受支持思考格式的开启与关闭请求，并验证显式配置优先于自动识别。
7. 运行时集成测试：不重启同一 Engine，更新配置后连续发起两次请求，确认第二次请求使用新地址、密钥和能力。
8. 识别接口测试：成功、模型不存在、缺少上下文能力、普通用户 403，并确认强制刷新能力缓存。
9. 测试接口测试：成功、上游失败、密钥脱敏、普通用户 403，并确认不持久化和不热更新。
10. 候选接口测试：模型列表、已保存密钥复用、草稿密钥、普通用户 403、失败脱敏和无副作用。

## 安全考虑

- 所有管理 API 统一复用 `_require_admin`。
- API 响应、前端状态和日志不包含 API Key 明文。
- 普通模型列表接口不暴露连接信息。
- URL 和数值在进入 Engine 前严格校验。
- 更新采用完整快照，避免并发请求读取到一半新、一半旧的配置。
