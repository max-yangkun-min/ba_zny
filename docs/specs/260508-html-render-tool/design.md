# 技术设计

## 架构概览

`RenderHtml` 作为 `BuiltinToolProvider` 的可选工具实现，不新增 provider。工具运行结果复用现有 `_meta.ui.resourceHTML` 协议，前端继续使用当前的 `ResourceIframe` 与 `resource-bridge` 处理渲染和交互。

```mermaid
flowchart TD
    A[EngineConfig] -->|enable_html_render_tool| B[Engine]
    B --> C[BuiltinToolProvider]
    C -->|配置开启时注册| D[RenderHtml]
    D -->|ToolResult JSON| E[_meta.ui.resourceHTML]
    E --> F[Tool UI Meta 提取]
    F --> G[前端 iframe srcDoc]
    G --> H[Resource Bridge]
```

## 配置设计

在 `EngineConfig` 中新增字段：

```python
enable_html_render_tool: bool = Field(
    default=False,
    validation_alias=AliasChoices(
        "BLADE_ENABLE_HTML_RENDER_TOOL",
        "enable_html_render_tool",
    ),
)
```

默认关闭。`Engine` 创建 `BuiltinToolProvider` 时将该配置注入 provider。

## 工具协议

运行时工具名为 `builtin:RenderHtml`。由于 `builtin` 属于内置 provider，LLM 可见名为 `RenderHtml`。

参数：

| 字段 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `html` | string | 是 | - | 要渲染的 HTML 片段或完整文档，最大 200KB |
| `title` | string | 否 | - | 卡片标题 |
| `target` | string | 否 | `inline` | `inline` 或 `preview` |
| `height` | integer | 否 | `360` | iframe 高度，范围 120-800 |

返回：

```json
{
  "message": "已渲染 HTML。",
  "_meta": {
    "ui": {
      "resourceHTML": "<!doctype html>...",
      "target": "inline",
      "height": 360,
      "title": "示例"
    }
  }
}
```

## HTML 包装与 Tailwind 注入

工具将模型提供的 `html` 包装为完整 HTML 文档，并在 `<head>` 中插入：

```html
<script src="https://cdn.tailwindcss.com"></script>
```

如果输入已经包含 `<head>`，脚本插入到 `<head>` 后；否则工具创建标准文档骨架。工具不做复杂 HTML 清洗，安全边界沿用当前 `resourceHTML` iframe sandbox 和 bridge 白名单。

## Bridge 说明

工具描述中提示模型可在 HTML 内使用：

```js
window.parent.postMessage({
  __resourceBridge: true,
  action: "appendInput",
  payload: { text: "补充到输入框的内容" }
}, "*")
```

支持动作：

| action | payload | 行为 |
| --- | --- | --- |
| `appendInput` | `{text: string}` | 追加输入框文本 |
| `addContext` | `{label: string, content: string}` | 添加上下文 |
| `sendMessage` | `{}` | 在用户激活事件中发送当前输入 |

## Mode 限制

`RenderHtml` 不加入 planning mode 的 `ToolFilter.include_names`，因此 planning mode 不可用。executing mode 在配置开启时使用默认工具集合，因此可用。

## 测试策略

1. provider 默认不列出 `RenderHtml`。
2. provider 开启后列出 `RenderHtml`，并保持 LLM 可见名由 registry 映射为 `RenderHtml`。
3. 调用工具返回 `_meta.ui.resourceHTML`，包含 Tailwind CDN、目标、标题与高度。
4. 参数校验覆盖缺少 `html`、非法 `target`、非法 `height`、超过 200KB。
5. `EngineConfig` 能从 `BLADE_ENABLE_HTML_RENDER_TOOL` 读取布尔值。
