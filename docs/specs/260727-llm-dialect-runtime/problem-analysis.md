# 已发现问题与解决方案

## 背景

在 OpenRouter 上验证 `anthropic/claude-fable-5`、`anthropic/claude-opus-4.6:batch` 和 `deepseek/deepseek-v4-flash` 时，发现自动检测、思考档位和聊天模型目录之间的能力判断不一致。本文件记录问题、根因和本 spec 后续实现的统一方案。

## 问题一：Fable 5 强制开启思考

### 现象

- 关闭思考时返回：`Reasoning is mandatory for this endpoint and cannot be disabled.`
- 自动检测报告写成“没有一种格式能关掉它（最接近的是 openrouter_reasoning）”。
- 聊天运行时如果发送 `reasoning.effort=none`，请求会直接得到 400。

### 根因

当前方言只表达“支持思考参数”，没有表达“思考必须开启”。`OpenAICompat.build_thinking_params()` 在关闭思考时会为 OpenRouter 生成 `reasoning.effort=none`，没有结合模型实际能力阻止该请求。探针也把“端点明确拒绝关闭”与“代理静默忽略参数”混为一类。

### 解决方案

为模型配置增加思考档位映射：

```json
{
  "supports_reasoning": true,
  "reasoning_required": true,
  "thinking_level_map": {
    "off": null,
    "minimal": null,
    "low": "low",
    "medium": "medium",
    "high": "high"
  }
}
```

当 `reasoning_required=true` 时：

1. 自动检测把匹配错误码和错误消息归类为“强制思考”，而不是“代理忽略参数”。
2. 前端隐藏“关闭思考”选项，并显示“该模型必须开启思考”。
3. 自动检测确认端点不支持关闭思考后，生成 `off: null` 建议；管理员应用后不再生成关闭思考选项。
4. 请求编译只接受映射中值不为 `null` 的档位，不再发送 `effort=none`。

## 问题二：Fable 5 的 xhigh/max 报错

### 现象

自动检测曾观察到模型返回推理内容，但当前真实聊天请求在多个档位都出现 `Provider returned an empty response`。在重新验证完成前，不能把 `medium/high/xhigh/max` 中的任何档位标记为用户可用。

### 根因

OpenRouter 方言表目前全局声明 `minimal/low/medium/high/xhigh/max`，并将模型选择的档位原样发送为 `reasoning.effort`。OpenRouter 的模型目录只声明支持 `reasoning` 或 `reasoning_effort`，没有保证每个模型、每个上游 Provider 都接受全部 effort 值。不同上游可能只接受 `low/medium/high`。

### 解决方案

1. 将思考档位映射视为“模型 + Provider 路由”能力，而不是只由方言决定。
2. `thinking_level_map` 中使用 `null` 表示明确不支持；未验证的档位不得出现在可选项中。
3. 请求编译前校验档位。遇到未支持档位时返回清晰的配置错误，不能把值原样发送给 Provider。
4. 自动检测只在候选档位中逐一验证，并生成包含全部标准键的完整映射；成功档位保存实际 Provider 值，拒绝、空流或没有实际推理效果的档位保存为 `null`，不要根据通用 OpenRouter 方言表假定支持。
5. 检测和真实请求使用同一 Provider 路由，避免检测验证 Azure、实际请求却路由到 Anthropic 或 Bedrock。
6. 对静默忽略 effort 的宽松后端，自动检测只能验证请求级可用性，不能可靠证明各档位的思考深度确实不同；检测报告明确提示该限制，由管理员决定是否应用。

Fable 5 在重新验证完成前的保守配置如下：

```json
{
  "thinking_level_map": {
    "off": null,
    "minimal": null,
    "low": "low",
    "medium": "medium",
    "high": "high",
    "xhigh": null,
    "max": null
  },
  "default_thinking_level": null
}
```

## 问题三：思考格式自动检测耗时过长

### 现象

Fable 5 在“思考开启格式”阶段长时间没有结果。

### 根因

`ModelProbeRunner` 会串行尝试多种思考格式。当前实现最多执行约 7 次开启请求；如果多个格式都返回推理内容，还会为每个格式再执行一次关闭请求，最多约 14 次请求。单次 HTTP 读取超时为 60 秒，强制思考模型会使总耗时显著增加。

### 解决方案

1. 已明确方言时只优先验证该方言，例如 OpenRouter 只先验证 `openrouter_reasoning`。
2. 开启请求成功、关闭请求返回“reasoning mandatory”后立即结束探针，不再测试其他格式。
3. 为探针设置独立的较短读取超时（建议 15 秒），不要复用普通聊天超时。
4. 每项探针记录开始、完成、超时和跳过原因，避免页面看起来像卡死。
5. 对 Batch-only、无 Chat 能力的模型在第一步直接跳过，不进入思考探针。

## 问题四：Batch 模型在聊天列表中仍可选

### 现象

`anthropic/claude-opus-4.6:batch` 在自动检测第三步调用 `/chat/completions` 时返回 404，但仍然出现在聊天模型选择器中。

### 根因

模型目录目前只读取并保存模型 ID、输入模态和上下文长度，没有保存 Chat、Batch、流式和工具能力。`/models` 返回的每个模型默认被构造为 `enabled=true`，聊天配置接口也只按 `enabled` 过滤。自动检测报告只是诊断结果，不会改变目录中的可用状态。

### 解决方案

扩展目录能力模型：

```python
supports_chat: bool
batch_only: bool
supports_streaming: bool
supports_tools: bool
supported_parameters: frozenset[str]
```

OpenRouter 适配至少识别模型 ID 的 `:batch` 后缀；更完整的实现读取模型端点信息，判断是否存在 Chat endpoint。之后：

1. Batch-only 模型保留在管理员目录中，但标记为“仅支持批处理”。
2. `/api/config/models` 只返回 `enabled and supports_chat` 的模型。
3. 设置默认模型和创建聊天会话时拒绝 Batch-only 模型。
4. 自动检测第一步返回 `skip`，说明“该模型仅支持 Batch API”，而不是发出必然失败的 Chat 请求。
5. 未来如需支持 Batch，新增独立的批处理提交、状态查询和结果读取链路，不复用即时聊天 `LLMClient.complete()`。

## 问题五：OpenRouter 上游空响应诊断不足

### 现象

流式读取时收到 `Provider returned an empty response`，OpenAI SDK 抛出 `APIError`。

### 根因

这是 OpenRouter 通过 SSE error 事件返回的上游 Provider 错误，不是 Blade 把正常消息解析成空内容。当前重试逻辑只处理 `_do_stream()` 正常返回 `None` 的情况；流式 `APIError` 会直接抛出，且日志只保存 `str(exc)`，丢失错误体和 Provider 信息。

### 解决方案

1. 保存 `APIError.body` 中的错误码、Provider、request ID 和 previous errors。
2. 区分“上游 Provider 空响应”和“流正常结束但没有文本”的两类空响应。
3. 对可重试的上游空响应做有限次数重试；对 400 参数错误不重试。
4. 检测与真实请求使用一致的 Provider 路由，并在报告中显示实际路由。

## 问题六：Sonnet 4.6 的关闭档位与多轮签名回放失败

### 现象

`openrouter.ai / anthropic/claude-sonnet-4.6` 自动检测后得到以下有效档位：

```json
{
  "off": "none",
  "minimal": null,
  "low": null,
  "medium": "medium",
  "high": "high",
  "xhigh": "xhigh",
  "max": "max"
}
```

- 用户选择“关”时，聊天发送前返回 `Input should be 'minimal', 'low', 'medium', 'high', 'xhigh' or 'max'`。
- 已有一轮思考回复后再选择“中”或“高”时，OpenRouter 返回 `Invalid signature in thinking block`。
- “超高”或“最高”在部分会话中可以完成，造成档位能力不一致的假象。

### 根因

这是两个互相独立的运行时缺陷，不代表自动检测得到的 `medium/high` 不受模型支持：

1. Socket `chat:send` 的 `reasoning_level` 枚举遗漏了产品统一档位 `off`。前端能展示并发送 `off`，但服务端在进入请求编译器前就被 Pydantic 拒绝，因此错误中只列出了其余六档。`off: "none"` 本身没有进入 OpenRouter 请求。
2. OpenRouter 流式响应会把一个 Anthropic signed thinking detail 拆成多个 SSE 片段。实测正文片段与签名片段都是 `type=reasoning.text, index=0`：前者含 `text`，后者含 `signature`。客户端此前直接 `extend` 数组，落盘后变成两个独立 detail；下一轮原样回放时，签名与它签署的正文不在同一个块中，所有 Anthropic 上游都会判定签名无效。

“超高/最高可以对话”只说明对应请求所在会话当时没有回放损坏的 signed thinking block，不能据此推断“中/高”档位不可用。签名错误发生在历史消息 `messages[n]`，发生时间早于当前档位产生新回复。

### 解决方案

1. Socket 输入协议和生成的前端 SDK 类型统一加入 `off`，使其和 `REASONING_LEVELS`、模型映射及用户 Select 使用同一组标准键。
2. 流式接收 `reasoning_details` 时按整数 `index` 合并片段；`text/summary/data/signature` 等增量字段合并到同一个 detail，元数据保持原值，不伪造、不解析也不修改签名。
3. 请求前历史准备再次执行同样的合并，修复已经落盘为多个同索引片段的本地会话；合并后再把 `reasoning_details` 回放给 OpenRouter。
4. 非流式响应已经返回完整 detail 数组，不做无依据的签名重写。
5. 增加回归测试，覆盖 `off` 通过 Socket 校验、流式正文/签名分片合并，以及旧历史发送前修复。

## 问题七：Fable 5 空流降级后出现 Python 解包异常

### 现象

Fable 5 选择“极低”后先收到 OpenRouter 空流，系统进入非流式降级，最终却显示：

```text
not enough values to unpack (expected 2, got 0)
```

### 根因

该异常与 `minimal` 档位无关。非流式降级直接调用 OpenAI SDK 的底层 `post()` 时传入了裸类型 `cast_to=dict`。SDK 会从目标字典类型中解包键类型和值类型；裸 `dict` 没有泛型参数，因此在 `construct_type()` 内部触发解包异常。

### 解决方案

非流式原始 JSON 响应使用 `cast_to=dict[str, Any]`，让 SDK 获得完整键值类型。保留原来的流式空响应识别和非流式降级策略，并增加测试断言，防止以后重新传入裸 `dict`。

## 问题八：Opus 4.8 每次自动检测得到的档位不同

### 现象

- 未检测时，OpenRouter 方言默认提供“关”到“最高”的标准候选档位，实际聊天均能完成。
- 第一次检测后只剩“关”。
- 第二次检测后变成“关 + 最高”。

### 根因

探针此前把“本次响应中实际出现可观察推理内容”当成“该 effort 档位受支持”。这对固定思考模型有效，但不适用于 Claude 的自适应思考：低、中、高档即使请求值被接受，面对 `Think briefly, then reply ok` 这类简单任务也可能直接回答；`max` 更容易产生可观察推理。因此，同一个可用档位会因为模型当次是否决定思考而在 `非 null/null` 之间变化。

此外，七档并发探测可能分别命中 OpenRouter 的不同上游。限流、超时、5xx 或空流属于临时运行状态，不能作为“模型不支持该档位”的证据。

### 解决方案

1. 开启档位的“可用”定义改为：真实流式聊天请求成功且正常结束。是否返回推理内容单独记录为效果证据，不再作为隐藏档位的必要条件。
2. `off` 仍使用严格行为判定：请求必须成功、正常结束且没有推理；强制思考模型明确拒绝关闭时仍保存 `off: null`。
3. HTTP 400/422 的稳定参数拒绝可以把档位置为 `null`；鉴权、路由和临时状态错误不能据此删除档位。
4. 限流、超时、5xx 和空流先重试一次；仍失败时标记为“本次无法确认”。候选值保留在检测证据中，但模型级映射保存为 `null`，未验证档位不得展示给用户。
5. 报告同时展示 `request_completed`、`reasoning_returned`、重试次数和判定原因，让管理员区分“请求可用但本次没有思考”与“参数被拒绝”。

## 问题九：环境变量是本地模型，但 OpenRouter 成为不可删除的默认 Provider

### 现象

- `.env` 中 `BASE_URL` 和 `MODEL_ID` 指向本地 Qwen。
- 模型服务页的 `active_provider_id` 却仍指向 ID 为 `default` 的 OpenRouter。
- 平台默认模型已经属于本地 Provider，但前后端仍以“默认 Provider 不能删除”为由禁止删除 OpenRouter。

### 根因

环境变量只是运行时模型配置尚未保存时的启动兜底。一旦管理员在模型服务页保存配置，平台用户偏好 `llm.runtime_config` 中的 Provider 集合优先于 `.env`。新增本地 Provider 不会自动改变历史遗留字段 `active_provider_id`，而删除接口和按钮又把该字段误当成不能变更的业务默认 Provider。

实际上需要保护的是“平台默认模型”，不是 legacy active Provider：平台默认模型决定新会话路由；`active_provider_id` 主要用于兼容旧的单 Provider 顶层连接字段。

### 解决方案

1. 如果待删除 Provider 拥有平台默认模型，阻止删除并提示先切换平台默认模型。
2. 如果待删除 Provider 只是当前 `active_provider_id`，但平台默认模型属于其他 Provider，则允许删除，并优先把 active Provider 切换到平台默认模型所属 Provider。
3. 没有平台默认模型归属可参考时，优先选择剩余的已启用 Provider，否则选择第一个剩余 Provider。
4. 切换 active Provider 时必须同时切换顶层 `service_config` 和 `auth_mode`，避免 `RuntimeModelSettings.__post_init__()` 把旧 Provider 连接反向覆盖到新 Provider。
5. 系统至少保留一个 Provider；删除最后一个 Provider 时明确拒绝。
6. 前端只在“最后一个 Provider”或“拥有平台默认模型”时禁用删除按钮，不再因为 ID 等于 `active_provider_id` 而禁用。

## 目标配置示例

Fable 5 当前应使用类似配置；验证成功后再由管理员启用并填写已验证档位：

```json
{
  "enabled": false,
  "disabled_by": "system",
  "disabled_reason": "即时聊天尚未验证成功",
  "chat_availability": "unhealthy",
  "dialect": "openrouter",
  "reasoning_required": true,
  "default_thinking_level": null,
  "thinking_level_map": {
    "off": null,
    "minimal": null,
    "low": "low",
    "medium": "medium",
    "high": "high",
    "xhigh": null,
    "max": null
  }
}
```

Batch 模型应使用类似目录状态：

```json
{
  "enabled": false,
  "disabled_by": "system",
  "disabled_reason": "该模型仅支持批处理",
  "chat_availability": "unsupported"
}
```

## 验收标准

1. Batch-only 模型不会出现在普通聊天模型选择器中，也不能成为默认模型。
2. Batch-only 模型自动检测在第一步以 `skip` 结束，并明确说明原因。
3. Fable 5 自动检测生成 `thinking_level_map.off=null` 建议；管理员应用后用户界面不会出现关闭思考选项。
4. Fable 5 选择未验证的 `xhigh/max` 时不会发出请求，而是提示档位不受支持。
5. OpenRouter 已明确方言的思考检测最多验证必要的请求，不再串行执行全部格式组合。
6. OpenRouter 流式上游空响应日志包含结构化错误信息，并按错误类型决定是否重试。
7. 配置允许 `off: "none"` 时，用户选择“关”能够通过 Socket 校验并生成 OpenRouter 关闭请求。
8. OpenRouter 把同一 signed thinking detail 拆成正文和签名片段时，系统应该按 `index` 保存为一个完整 detail。
9. 已落盘的同索引推理片段在下一轮发送前能够合并，Sonnet 4.6 切换 `medium/high/xhigh/max` 时不再因 Blade 破坏签名而失败。
10. Fable 5 空流进入非流式降级时不再触发 SDK 字典类型解包异常。
11. Opus 4.8 对同一组成功请求重复检测时，不再因为自适应思考是否输出可见推理而删除低、中、高等档位。
12. 档位探针遇到限流、超时、5xx 或空流时在报告中保留候选证据并标为本次无法确认，但模型级映射保存为 `null`，用户不能选择未验证档位。
13. 删除 legacy active Provider 时，如果平台默认模型属于其他 Provider，系统自动切换 active Provider 并保留平台默认模型。
14. 平台默认模型所属 Provider 在切换默认模型前不能删除；最后一个 Provider 不能删除。
15. 基础回复探针收到正常结束但没有文本或工具调用的 SSE 时，不能把模型标记为 `available`。
16. 已启用模型在真实聊天中经过内部有限重试后仍为空时，系统自动标记为 `unhealthy`、关闭启用开关并从普通用户列表隔离；Provider 明确空流异常路径的非流式降级同样无可用输出后才进入该状态，管理员重新检测成功后才能手动恢复启用。

## 设计决策补充

### 关闭思考的处理方式

关闭思考不再是独立的运行时开关，而是思考档位映射中的一个可选键。自动检测确认模型不支持关闭思考时，生成配置建议，把：

```json
"off": "none"
```

改为：

```json
"off": null
```

管理员应用建议后，用户 Select 只展示映射值不为 `null` 的键。请求编译器也只接受当前映射中的有效值；收到已废弃的关闭开关或 `off` 请求时，应返回配置已失效的业务错误，不得静默改写为 `low` 或其他档位。

### “Provider returned an empty response”的处理方式

Fable 5 当前在多个思考档位都收到相同的 `Provider returned an empty response` 时，不能简单将所有档位映射为 `low`。该消息表示上游没有产生有效响应，不等价于“该 effort 值不支持”。应按以下顺序处理：

此前自动检测存在一个假阳性：只要 SSE 中存在 `choices` 且收到 `[DONE]` 或 `finish_reason`，即使没有正文和工具调用，也会把基础回复能力判定为通过；真实聊天则要求至少存在正文或工具调用。因此同一响应会在检测侧成为 `available`，在聊天侧重试后成为空响应。

1. 为检测请求显式设置 `max_tokens`，避免上游因缺少输出上限而异常。
2. 使用 `stream=false` 和固定 Provider 路由分别验证 `low/medium/high`，记录实际 provider、状态码、错误体和 request ID。
3. 如果非流式也全部失败，模型没有可验证的思考档位，标记为“暂不可用”，不进入用户模型列表。
4. 自动检测和真实聊天统一要求至少出现文本内容或工具调用；仅有结束事件、usage 或 reasoning 的流式响应不能判定为可用。
5. 如果真实聊天经过有限重试后仍为空，立即把模型标记为 `unhealthy`、设置 `enabled=false` 并从普通用户列表隔离；Provider 明确空流异常路径还会先尝试现有非流式降级。模型服务页同步显示关闭且不可操作，等待重新检测成功后再由管理员手动启用。
6. 只有至少一个档位在与真实聊天相同的请求条件下成功，才能生成用户可选档位和默认档位。

### 用户模型列表的可用性规则

用户不应看到 Provider 内部类型或探测失败细节。服务端返回用户模型列表前必须同时满足：

```text
enabled
and chat_availability == available
and（模型支持思考时，thinking_level_map 至少有一个非 null 值）
```

前端的思考档位只能来自模型 `thinking_level_map` 中值不为 `null` 的键，不能直接使用方言的全局默认档位。管理员界面可以展示“仅批处理”“检测失败”“流式不可用”等状态，但普通用户界面只展示能够直接使用的模型和档位。

### 用户模型思考偏好

用户偏好是“用户 + 模型”的设置，不是平台级默认值。用户在某个模型的 Select 中选择档位后，保存统一档位 key；请求编译时再通过当前模型的 `thinking_level_map` 转换为 Provider effort：

```json
{
  "<model_config_id>": "<thinking_level>"
}
```

例如用户在模型 `mdl_01` 上选择“高”，则保存：

```json
{
  "mdl_01": "high"
}
```

再次选择该模型时恢复统一档位 `high`，请求时才读取 `thinking_level_map["high"]`。如果管理员修改了模型映射，使保存的档位不再可用，则回退到该模型新的默认可用档位，并更新用户偏好；如果没有任何可用档位，则该模型不进入用户模型列表。

### Chat 能力的自动判定与管理员操作

Batch-only 模型不要求管理员先手动测试后再禁用，而是采用“确定性自动判定 + 未知状态隔离”的方案。确认即时聊天不可用后，系统直接自动禁用该模型。

模型目录增加独立的即时聊天可用性状态。`enabled` 是最终启用状态，系统可以根据确定的能力证据自动修改它，但必须保存禁用来源和原因：

```python
chat_availability: Literal[
    "unknown",       # 目录没有足够证据，尚未验证
    "available",     # Chat 请求和流式能力已验证
    "unsupported",   # 明确只有 Batch 或不支持 Chat
    "unhealthy",     # 支持 Chat，但最近检测失败
]
```

判定规则：

1. 模型 ID 明确以 `:batch` 结尾，或 Provider 端点目录明确没有 Chat endpoint 时，系统自动设置 `chat_availability=unsupported` 并将 `enabled=false`，普通用户不可见，管理员界面显示“仅支持批处理/已自动禁用即时聊天”。
2. 目录无法判断 Chat 能力的模型，初始为 `unknown`。这类模型不需要管理员手动关闭，但普通用户不可见；管理员运行自动测试并验证成功后，状态才变为 `available`。
3. Chat 请求或流式检测遇到网络超时、限流、5xx、上游空响应等临时错误时设置为 `unhealthy`，普通用户不可见，但不因单次临时错误改写管理员状态。只有明确能力不支持，或在有限重试后得到稳定的非临时失败证据时，才自动设置 `enabled=false`。
4. 自动禁用时必须保存 `disabled_reason`、`disabled_by=system` 和检测时间。重新检测成功后只把 `chat_availability` 改为 `available`，由管理员决定是否恢复启用；管理员手动禁用的模型不得被自动检测启用。
5. 设置默认模型、创建会话和发送聊天请求都必须再次校验 `chat_availability=available`，不能只依赖前端列表过滤。

因此，管理员界面可以展示模型启用状态和自动禁用原因：

```text
模型状态：已禁用
禁用原因：系统检测到仅支持 Batch
```

管理员界面还必须区分“检测运行过”和“检测通过”。`probed_at` 只表示完成过一次检测，不能单独作为成功依据：

- `unknown` 且尚未检测：显示“等待自动检测”
- `unknown` 且已有检测时间：显示“检测未通过，请检查模型配置”，不显示成功勾号
- `available` 且已有检测时间：显示成功勾号；未启用时显示“检测通过，可启用”
- `unsupported`：显示“不能用于即时对话”或系统保存的具体原因
- `unhealthy`：显示“当前暂不可用，请重新检测”

因此，手动乱填的模型即使自动检测已结束且没有产生兼容配置建议，只要基础 Chat 能力没有得到验证，就仍应显示检测未通过并保持启用开关不可操作，不能再提示“完成自动检测后可用”。

只有自动测试成功且管理员启用后，模型才进入普通用户列表；用户不需要理解 Batch、Chat endpoint 或 Provider 探针等技术概念。

### Provider 与模型变更时的默认状态

自动禁用应在模型进入目录的入口完成，而不是等普通用户先选中后再失败：

1. 新增 Provider 并首次同步模型时，目录模型先进入 `enabled=false`、`chat_availability=unknown`；明确识别为 Batch-only 或无 Chat endpoint 的模型同时记录具体禁用原因。
2. Provider 刷新模型时，新出现的模型默认保持禁用，等待检测；已确认 Batch-only 或无 Chat endpoint 的模型立即自动禁用。
3. 刷新过程中出现网络超时、鉴权失败或目录暂时不可读时，不得据此批量禁用已有模型；只有能力证据明确、得到稳定的非临时失败，或相同配置连续 3 次 Chat 探针失败时才自动禁用。
4. 管理员手动添加模型时，模型默认禁用，并要求连接测试或自动检测成功后才能启用。
5. 系统自动禁用的模型重新检测成功后可以提供“恢复启用”操作，但不能直接自动启用；管理员手动禁用的模型也不能因为目录刷新或探针成功而自动启用。

这样普通用户列表从一开始就只包含已经验证可用的模型，管理员也不需要先手动关闭 Batch 或未知模型。

### 自动状态变更与检测建议的边界

系统可以自动执行安全状态变更：

- 新模型默认 `enabled=false`、`chat_availability=unknown`
- 明确 Batch-only 或没有 Chat endpoint 时自动设置 `enabled=false`、`chat_availability=unsupported`
- 普通用户列表自动过滤非 `available` 模型

模型请求参数仍遵循建议审核流程。探针逐档验证后生成完整建议，由管理员确认后保存。例如支持关闭、低和高时：

```json
{
  "thinking_level_map": {
    "off": "none",
    "minimal": null,
    "low": "low",
    "medium": null,
    "high": "high",
    "xhigh": null,
    "max": null
  }
}
```

如果模型强制思考，则 `off` 同样为 `null`。用户看到的档位始终等于完整映射中值不为 `null` 的键；管理员应用建议时使用探针结果，不使用方言的全局默认映射覆盖它。这样能力安全边界立即生效，同时不会绕过现有的“检测不自动修改请求参数”原则。

## 问题九：离线 Provider 阻断其他 Provider 的配置

原实现每次保存都会强制刷新全部已启用 Provider，并把聚合目录的 `stale/incomplete` 当成全局失败。因此，本地 Qwen 在非内网环境无法访问时，即使管理员只修改 OpenRouter 模型或应用 OpenRouter 的检测结果，也会被统一的“无法刷新模型列表”错误阻断，还会等待无关连接超时。

解决方式是保留目录的整体健康状态，同时记录具体不可用的 Provider ID。单模型和单 Provider 操作只刷新并校验目标 Provider，其他 Provider 使用已有快照且不发起网络请求。目标连接失败时错误应明确显示 Provider 名称；只有“刷新全部”操作才要求检查全部 Provider。

## 问题十：带 Provider 前缀的路由误判图片能力

会话 `2026-0730-1407-bc2lobsa` 使用 `provider-a61a20b7fa::anthropic/claude-opus-4.8`。模型配置中的图片能力跟随 OpenRouter 目录，目录已确认该模型支持图片；但多模态策略在合并请求配置时用内部 `model_config_id` 覆盖了 profile 的真实模型 ID，并清除了 `model_capabilities_resolved`。随后 `/models` 匹配 `provider::model` 失败，策略按安全默认值返回不支持，历史因此写入“图片未发送给模型”。

修复后，已解析 profile 的 `config_id` 与请求路由一致时，图片能力策略保留 profile 的真实模型 ID和已解析能力，只合并其他请求级字段。这样模型请求、图片能力判断和目录查询都使用同一个 Provider 模型 ID。
