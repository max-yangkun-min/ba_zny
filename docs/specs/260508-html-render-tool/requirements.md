# 需求文档

## 简介

为 Blade Agent 增加内置 HTML 渲染工具，让模型可以在对话中生成业务友好的交互式界面、报告卡片和预览面板。工具默认关闭，通过环境变量显式开启，避免改变现有会话的工具面。

## 需求

### 需求 1 - 内置 HTML 渲染工具

**用户故事：** 作为业务用户，我想在对话中直接看到可交互的界面或报告卡片，以便更直观地查看和继续处理 AI 生成的内容。

#### 验收标准

1. 当 `BLADE_ENABLE_HTML_RENDER_TOOL` 未开启时，系统不应该向模型暴露 `RenderHtml` 工具。
2. 当 `BLADE_ENABLE_HTML_RENDER_TOOL` 开启且会话处于 executing mode 时，系统应该向模型暴露 `RenderHtml` 工具。
3. 当会话处于 planning mode 时，即使配置开启，系统也不应该向模型暴露 `RenderHtml` 工具。
4. 当模型调用 `RenderHtml` 时，如果提供合法 `html`，那么系统应该返回 `_meta.ui.resourceHTML`，让前端复用现有资源卡片协议渲染 HTML。
5. 当模型调用 `RenderHtml` 时，如果未提供 `target`，那么系统应该默认使用 `inline`。
6. 当模型调用 `RenderHtml` 时，如果未提供 `height`，那么系统应该默认使用 `360`。
7. 当模型调用 `RenderHtml` 时，如果 `height` 小于 120 或大于 800，那么系统应该返回参数错误。
8. 当模型调用 `RenderHtml` 时，如果 `html` 超过 200KB，那么系统应该返回参数错误。

### 需求 2 - 业务友好的默认样式能力

**用户故事：** 作为模型调用者，我想使用 Tailwind 类名快速设计界面，以便减少冗长自定义 CSS 并保持视觉质量。

#### 验收标准

1. 当 `RenderHtml` 返回 `resourceHTML` 时，系统应该自动在 HTML 的 `<head>` 中插入 Tailwind CSS CDN 脚本。
2. 当模型查看工具说明时，工具描述应该明确说明页面已内置 Tailwind CSS，并建议使用 Tailwind 类名而非自定义 CSS。
3. 当工具说明包含示例时，示例应该使用 Tailwind 类名展示界面写法。

### 需求 3 - 资源卡片桥接能力

**用户故事：** 作为业务用户，我想从 HTML 卡片继续补充上下文或发送消息，以便把卡片中的选择带回 Blade Agent。

#### 验收标准

1. 当 HTML 通过 `window.parent.postMessage` 发送 `appendInput` 信封时，前端应该沿用现有 bridge 将文本追加到输入框。
2. 当 HTML 通过 `window.parent.postMessage` 发送 `addContext` 信封时，前端应该沿用现有 bridge 添加上下文。
3. 当 HTML 通过用户激活事件发送 `sendMessage` 信封时，前端应该沿用现有 bridge 发送当前输入。
4. 当工具返回 HTML 时，工具描述应该告知模型上述 bridge 能力和消息格式。
