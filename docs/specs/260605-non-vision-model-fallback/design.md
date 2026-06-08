# 技术设计

## 架构概览

本功能新增一条模型能力驱动的图片处理链路：

```text
Provider /models
  input_modalities / architecture.input_modalities / architecture.modality
        ↓
ModelCapabilityService
  模型能力缓存、手动覆盖、保守 fallback
        ↓
MultimodalPolicy
  当前请求模型是否支持图片、请求体预算、上下文预算
        ↓
两条图片入口
  用户输入 message 多模态内容
  read_file 工具读取图片
        ↓
统一图片处理
  MIME sniff → resize → encode → image part 或文本占位
        ↓
OpenAI-compatible LLM client
```

核心原则：

- 能力判断以“当前请求实际模型”为准，而不是只看默认模型。
- 后端必须兜底，前端提示只是体验优化。
- 用户 message 图片和工具读图共用图片缩放、编码和预算逻辑，但入口降级文案不同。
- 非多模态模型不应该收到 `image_url`。
- provider 报错不是正常控制流，系统应在请求前降级。

## 模型能力

### 数据模型

新增内部模型能力结构：

```python
@dataclass(frozen=True, slots=True)
class ModelCapabilities:
    provider: str
    model: str
    base_url: str
    input_modalities: frozenset[str]
    output_modalities: frozenset[str]
    context_window: int | None
    max_output_tokens: int | None
    supports_tools: bool | None
    source: Literal["remote", "cache", "manual", "fallback"]
    fetched_at: float | None

    @property
    def supports_image_input(self) -> bool:
        return "image" in self.input_modalities
```

前端模型选项扩展为：

```ts
interface ModelOption {
  id: string
  label: string
  inputModalities?: string[]
  supportsImage?: boolean
}
```

保持字段可选，避免老前端或测试 fixture 立即破坏。

### Provider 元数据解析

解析优先级：

1. `input_modalities`
2. `architecture.input_modalities`
3. `input`
4. `architecture.input`
5. `modality`
6. `architecture.modality`

OpenRouter 旧格式示例：

```json
{
  "architecture": {
    "modality": "text+image->text"
  }
}
```

解析规则：

```python
def normalize_input_modalities(item: dict[str, Any]) -> set[str]:
    for key_path in (
        ("input_modalities",),
        ("architecture", "input_modalities"),
        ("input",),
        ("architecture", "input"),
    ):
        value = get_nested(item, key_path)
        if isinstance(value, list):
            return {str(v).strip().lower() for v in value if str(v).strip()}

    for key_path in (("modality",), ("architecture", "modality")):
        value = get_nested(item, key_path)
        if isinstance(value, str) and value.strip():
            left = value.split("->", 1)[0]
            return {
                part.strip().lower()
                for part in left.replace(",", "+").split("+")
                if part.strip()
            }

    return {"text"}
```

缺少字段时默认 `{"text"}`，因为本项目要兼容 OpenRouter 免费模型和自建模型，保守默认比 Codex 的默认 `text+image` 更安全。

### 缓存

复用 `/api/config/models` 当前 600 秒缓存思路，缓存 key 继续包含：

```text
base_url
api_key
ssl_verify
```

缓存值从纯模型 ID 扩展为模型能力列表。后端内部能力查询也使用同一缓存，避免聊天请求中重复访问 provider。

### 手动覆盖

保留 `.env`：

```text
SUPPORTS_VISION=false
```

语义调整为强制关闭图片输入。也就是说：

- `SUPPORTS_VISION=false`：所有模型都按不支持图片处理。
- 未设置或 `true`：以模型元数据为准。

后续可增加更细粒度配置，但本阶段不引入复杂 DSL。

## 用户图片 message 链路

### 当前链路

前端 `ChatInput` 中，上传、拖拽系统文件、粘贴截图曾经进入附件路径链路：

```text
appendFiles()
  pending attachment
    ↓ submit
uploadFiles(sessionId, ".", files)
    ↓
buildMessageContent()
  [附件: xxx.png] 已上传到工作区路径: xxx.png
    ↓
Socket chat:send
    ↓
host/orchestrator/chat_history.py
  _inject_image_attachments()
```

### 改造后行为

临时需求调整后，用户在对话框中直接上传的图片不再通过附件路径文本由后端 `_inject_image_attachments()` 二次注入。前端应在发送 `chat:send` 时把图片作为本轮 `message.content` 的多模态 part 传给后端；后端只负责基于当前请求模型能力做保底降级。

推荐消息结构：

```json
[
  {"type": "text", "text": "请帮我看这张截图"},
  {"type": "image_url", "image_url": {"url": "data:image/png;base64,..."}}
]
```

`MultimodalPolicy` 仍用于判断当前请求是否允许图片，以及控制单图大小、总 payload 和上下文预算：

```python
@dataclass(frozen=True, slots=True)
class MultimodalPolicy:
    supports_image_input: bool
    max_image_payload_bytes: int
    max_total_image_payload_bytes: int
    context_window: int | None
    context_safety_ratio: float
```

处理结果：

```python
@dataclass(frozen=True, slots=True)
class ImageInjectionResult:
    content: Any
    sent_images: list[ImageAttachmentInfo]
    omitted_images: list[ImageAttachmentInfo]
    warnings: list[str]
```

规则：

- 支持图片：`message.content` 中已有的图片 part 可继续进入 LLM 请求。
- 不支持图片：构建 LLM 请求前移除图片 part，并在文本中保留占位。
- 超出单图大小、总 payload 或上下文预算：预算外图片保留文本说明。
- 不按单轮图片张数做固定限制。

占位示例：

```text
[图片未发送给模型: invoice.png]
原因: 当前模型不支持图片输入。图片已保存到工作区路径: invoice.png
```

预算超限示例：

```text
[图片未发送给模型: page_05.png]
原因: 本轮图片总大小超过限制。
```

### 前端提示

前端从 `/api/config/models` 获取 `supportsImage`：

- 当前模型不支持图片且用户添加图片：显示提示“当前模型不能直接查看图片，发送后只会保留图片说明”。
- 用户切换到文本模型时：保留附件，不清空草稿。
- 发送按钮不强制禁用，避免用户无法提交图片说明；但提示必须清楚。

选择“允许继续发送但降级”的策略，比直接阻止发送更适合本项目业务用户。用户上传图片后通常还会写文字说明，即使模型不能看图，也应该能继续处理文本上下文。

## read_file 图片链路

### 当前链路

`FileOpsToolProvider` 读取图片时会：

```text
检查扩展名和大小
resize_image()
返回 text + image_url
```

`TOOL_RESULT_IMAGE_MODE=disabled` 时只返回文本占位。

### 改造后行为

`FileOpsToolProvider` 初始化或调用时需要拿到当前请求模型能力。推荐在工具调用上下文中加入当前 `LLMProfile` 派生出的 `MultimodalPolicy`，避免工具层重新解析 `.env`。

规则：

- `supports_image_input=true` 且 `TOOL_RESULT_IMAGE_MODE != disabled`：返回图片内容。
- `supports_image_input=false`：返回文本占位，不返回图片 part。
- 超出单图大小、总 payload 或上下文预算：返回文本占位或错误说明。
- 不按单轮读取图片张数限制 `read_file` 的图片结果。

工具结果占位：

```text
已读取图片: screenshots/home.png
当前模型不支持图片输入，未向模型发送图片内容。图片仍保存在工作区，可切换支持图片的模型后重新读取。
```

这与用户附件占位不同：工具结果强调“本次工具读取未发送图片内容”，便于 agent 自我修正。

## 图片处理

### 缩放参数

参考 Codex 和 pi 两套实现，本项目建议把最大边从当前 `1280` 提升到可配置默认 `2048`：

```text
BLADE_IMAGE_MAX_DIMENSION=2048
BLADE_IMAGE_JPEG_QUALITY=85
BLADE_IMAGE_MAX_BYTES=4718592   # 4.5MB
```

原因：

- `1280` 对 UI 截图、表格、合同小字偏保守，容易损失文字细节。
- `2048` 是开源 harness 常见折中值，读图能力更稳定。
- 字节上限比尺寸上限更能保护 provider 请求体。

### 编码策略

统一函数：

```python
def prepare_image_for_prompt(raw: bytes, filename: str, options: ImagePrepareOptions) -> PreparedImage:
    ...
```

输出：

```python
@dataclass(frozen=True, slots=True)
class PreparedImage:
    data: bytes
    mime_type: str
    original_size: tuple[int, int]
    prepared_size: tuple[int, int]
    encoded_bytes: int
    was_resized: bool
```

策略：

- 小图且 MIME 为 PNG/JPEG/WebP：尽量保留原始字节。
- 超过尺寸或字节限制：按比例缩放。
- 照片类优先 JPEG 85。
- 透明图、截图类可以保留 PNG；如果 PNG 超过字节限制，再尝试 JPEG。
- GIF 默认取首帧并转 PNG，避免动图语义不稳定。

### 坐标和尺寸提示

当图片被缩放时，可在文本 part 中追加简短说明：

```text
[图片已缩放: 原始 4000x3000，发送 2048x1536]
```

这对 UI 定位、截图分析和后续裁剪有帮助。

## 图片负载预算

### 默认限制

建议默认值：

```text
BLADE_MAX_IMAGE_PAYLOAD_BYTES=4718592
BLADE_MAX_TOTAL_IMAGE_PAYLOAD_BYTES=12582912
BLADE_CONTEXT_SAFETY_RATIO=0.8
```

语义：

- 单张编码后最多 4.5MB。
- 单轮总图片 payload 最多 12MB。
- 文本 token、历史 token、工具 token、图片估算 token 合计不超过上下文窗口 80%。
- 不设置单轮图片张数上限；是否发送由模型能力、单图大小、总 payload 和上下文预算决定。

### 图片 token 估算

短期先使用保守估算：

```text
每张图片按 2500 tokens 估算
```

后续可以按模型族或尺寸细化：

- `<=1024`：1500 tokens
- `<=2048`：2500 tokens
- 超过则必须缩放后再估算

估算只用于预算判断，不写入真实 usage。

### 超限处理

顺序：

1. 先缩放图片。
2. 再按单图字节限制过滤。
3. 再按总图片 payload 限制选择。
4. 最后按上下文预算判断是否需要进一步降级。

所有被省略的图片都必须保留文本清单，不能静默丢弃。

## 历史和模型切换

`host/llm/client.py` 现有 `_strip_images()` 可以继续作为最后防线，但不能作为唯一策略。

新增前置策略：

- 构建 LLM 请求前根据当前模型能力处理历史消息。
- 当前模型不支持图片时，将历史中的 `image_url` 替换为文本占位。
- 当前模型支持图片时，历史图片仍参与总 payload 和上下文预算；超出预算时替换为占位。
- 进入历史或 LLM 上下文的消息如果包含图片 part，应该记录内部索引，例如 `_image_part_indices: [1, 3]`。
- 纯文本模型请求准备阶段优先使用 `_image_part_indices` 快速删除或替换图片 part，避免每次发送都全量遍历所有历史消息内容。
- 视觉模型请求准备阶段不删除图片 part，但必须在发给 provider 前移除 `_image_part_indices` 等内部字段。
- 对旧会话或缺少索引的消息，继续使用内容扫描作为兼容 fallback，确保切换到文本模型时不会发送历史 `base64` 图片。

占位：

```text
[历史图片已省略: 当前模型不支持图片输入]
```

### 图片位置索引

索引记录只描述位置，不复制图片内容：

```json
{
  "role": "user",
  "content": [
    {"type": "text", "text": "分析这个"},
    {"type": "image_url", "image_url": {"url": "data:image/png;base64,..."}}
  ],
  "_image_part_indices": [1]
}
```

索引来源：

- 用户 message 图片：后端接收 `message.content` 后，在持久化历史前记录图片 part 索引。
- 工具图片结果：`ToolResult.extra_content` 合成 tool message 后，在持久化历史前记录图片 part 索引。
- 历史构建：`ContextBuilder` 保留 `_image_part_indices` 给 LLM request preparation 使用。

处理规则：

- 文本模型：按索引移除图片 part，并插入或保留文本占位。
- 视觉模型：保留图片 part，删除内部索引字段。
- 索引越界或内容结构变化：忽略该索引，并回退扫描当前消息内容。
- 不把索引写入 provider 请求体。

当 provider 仍返回图片能力错误，例如 OpenRouter：

```text
No endpoints found that support image input
```

LLM client 应捕获并包装为业务错误：

```text
当前模型不支持图片输入，请切换支持图片的模型，或移除图片后重试。
```

同时当前进程可把该模型能力标记为不支持图片，避免重复报错。

## 图片 URL

本阶段不把普通 URL 自动当图片处理。

原因：

- 用户粘贴 URL 可能只是希望模型阅读文本链接。
- 静默下载会带来安全、隐私和网络超时问题。
- OpenRouter 和自建服务对远程图片 URL 支持不一致。

后续如果做显式“添加图片链接”入口，应先下载到工作区，再走本地图片处理链路：

```text
URL → 下载校验 → workspace 文件 → prepare_image_for_prompt → image_url 或文本占位
```

下载限制：

- 仅允许 `http` / `https`。
- 禁止内网地址，除非本地开发显式开启。
- 限制响应大小和超时。
- 校验 `Content-Type` 和实际 MIME。

## OCR 降级

OCR 不作为默认行为。

推荐配置：

```text
BLADE_IMAGE_FALLBACK_OCR=disabled
```

未来可选值：

```text
disabled
manual
auto_for_text_only
```

本阶段只在设计中预留接口：

```python
class ImageTextExtractor(Protocol):
    async def extract(self, path: Path) -> ImageTextExtractionResult: ...
```

OCR 文本进入模型时必须标注：

```text
[OCR 结果，来源: invoice.png，可能不准确]
...
```

不建议默认 OCR 的原因：

- OCR 会把视觉任务误导成纯文本任务。
- 图表、UI、照片不适合默认 OCR。
- OCR 增加延迟、成本和隐私风险。

## API 变化

### GET /api/config/models

现有响应：

```json
{
  "default": "model-id",
  "models": [
    {"id": "model-id", "label": "Model"}
  ]
}
```

扩展响应：

```json
{
  "default": "model-id",
  "models": [
    {
      "id": "model-id",
      "label": "Model",
      "inputModalities": ["text", "image"],
      "supportsImage": true
    }
  ]
}
```

### chat:send 错误

新增结构化错误码：

```text
IMAGE_INPUT_UNSUPPORTED
IMAGE_INPUT_TOO_LARGE
IMAGE_INPUT_TOO_MANY
IMAGE_CONTEXT_BUDGET_EXCEEDED
```

错误用于前端提示，不用于普通降级路径。普通降级应该尽量继续发送文本说明。

## 测试策略

### Python

- `tests/test_model_capabilities.py`
  - 解析 `input_modalities`
  - 解析 `architecture.input_modalities`
  - 解析 `architecture.modality`
  - 缺省时回退 `text`
- `tests/test_chat_image_attachments.py`
  - 文本模型下用户 message 图片 part 不进入 LLM 请求
  - 视觉模型下 message 图片 part 保留
  - 总 payload 或上下文超限时保留文本说明
- `tests/test_file_ops_images.py`
  - 文本模型下 `read_file` 图片返回占位
  - 视觉模型下 `read_file` 图片返回图片内容
  - `TOOL_RESULT_IMAGE_MODE=disabled` 始终占位
- `tests/test_llm_image_fallback.py`
  - 历史图片在文本模型下被替换
  - 带 `_image_part_indices` 的历史图片可按索引快速替换
  - 视觉模型保留历史图片但不泄漏内部索引字段
  - 缺少索引的旧历史仍通过 fallback 扫描替换
  - OpenRouter 图片能力错误被包装成业务错误

### 前端

- `ChatInput`：
  - 文本模型添加图片时显示提示
  - 切换模型后附件仍保留
  - 超出图片负载预算显示提示
- `ModelSelector`：
  - 支持图片模型显示标识
  - 文本模型不显示图片能力标识

### 环境检查

现有 `vision` 和 `image_mode` 检查继续保留，但语义调整：

- 当模型元数据声明不支持图片时，检查应跳过并给出明确说明。
- 当模型元数据声明支持图片但实际请求失败时，检查失败并建议禁用或切换模型。

## 迁移计划

1. 扩展模型能力解析和 `/api/config/models` 响应。
2. 后端聊天请求按当前模型能力生成 `MultimodalPolicy`。
3. 输入框上传图片改为直接写入 message 多模态内容，后端按能力和预算做请求前降级。
4. `read_file` 图片结果改为能力和预算驱动。
5. 历史消息记录图片 part 位置，文本模型请求前按索引替换历史图片。
6. 前端模型选择器和输入框增加提示。
7. 增加 provider 图片错误捕获，作为最后防线。
8. 后续单独评估 OCR 降级。

## 风险和边界

- 部分 provider 的 `/models` 元数据可能不准确，因此仍需要运行时错误捕获。
- 自建模型服务如果默认不返回模态字段，会被保守当作文本模型，需要补齐模型元数据或后续增加手动覆盖。
- 提升图片最大边到 `2048` 会增加请求体和延迟，需要配合总 payload 限制。
- 前端提示不能作为安全边界，后端必须保证文本模型不会收到图片。
- OCR 不在首期实现范围内，只预留接口。
