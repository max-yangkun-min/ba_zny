# 技术设计 — 应用预览元素选中反馈

> 配合 [requirements.md](./requirements.md) 阅读。本文覆盖右侧 HTML 文件预览，以及应用开发 v2“测试预览”运行页面的“渲染元素选中 → 评论 → 发送给模型 → 修改源文件”链路。

## 一、设计目标

1. **面向右侧预览编辑**：用户打开工作区 `.html/.htm` 文件后可在“渲染”视图点选元素；应用开发 v2 调试服务启动后，也可在“测试预览”运行页面点选元素。
2. **非多模态模型可用**：选中结果保存为结构化文本上下文，并同时附加选中区域截图；非多模态模型会自动忽略图片，仍可使用文本上下文。
3. **可定位源文件**：HTML 文件预览提供文件路径、源 HTML 片段、行号/文本锚点；运行页面预览提供页面 URL、路由、可见文字和选择器，帮助智能体在前端源码中定位组件。
4. **复用现有上下文通道**：前端已有 `useUiBridgeStore.addPendingContext()` 和 ChatInput 的 `[上下文: label]\ncontent` 序列化能力，本功能复用该通道，不新增 `chat:send` 消息结构。

## 二、现有能力对齐

### 右侧 HTML 文件预览现状

- `resolveSessionFilePreviewTarget()` 会把 HTML/HTM 文件解析为 `PreviewTarget { type: "html", content, title, key }`。
- `PreviewPanel` 对 `type: "html"` 渲染 `HtmlPreview`。
- `HtmlPreview` 当前支持“渲染 / 源码 / 新窗口”，渲染视图使用 `<iframe srcDoc={content} sandbox="allow-scripts allow-forms" />`。
- 源码/Markdown 预览已有文本选中引用能力（`TextArtifactView` + `SelectionQuoteButton`），但 HTML 渲染视图尚不能选择渲染后的元素。

### 已有聊天上下文链路

`ChatInput.buildSubmitPayload()` 会把 `pendingContexts` 转为普通文本 part：

```ts
{
  type: "text",
  text: `[上下文: ${context.label}]\n${context.content}`,
}
```

因此本功能把“HTML 选中项”写入 `pendingContexts`，并可在该上下文上附加 `imageUrl`。ChatInput 发送时会把文本上下文和截图 `image_url` 放在同一轮消息里；非多模态模型会走现有图片降级策略，忽略图片并保留文本上下文。

## 三、总体架构

```mermaid
flowchart LR
  User[用户] --> HtmlPreview[HtmlPreview 渲染视图]
  HtmlPreview -- 开启选择模式 --> SrcDoc[HTML srcDoc iframe]
  SrcDoc --> Injected[预览副本内选择脚本]
  Injected -- 高亮/采集元素 --> Injected
  Injected -- postMessage: htmlElementSelected --> HtmlPreview
  HtmlPreview --> Formatter[formatHtmlElementSelection]
  Formatter --> Store[useUiBridgeStore.pendingContexts]
  Store --> ChatInput[聊天输入框上下文胶囊]
  User --> Comment[用户输入评论]
  ChatInput -- chat:send 文本 part + 可选 image_url --> Server[server socketio]
  Server --> Model[模型]
  Model --> FileEdit[读取并修改对应 HTML 文件]
```

## 四、核心数据模型

### 4.1 HtmlElementSelectionContext

逻辑结构如下，实际进入模型时序列化为 Markdown + JSON，便于模型阅读和代码搜索：

```ts
interface HtmlElementSelectionContext {
  schema: "blade.html_element_selection.v1"
  selected_at: string
  file: {
    path: string              // PreviewTarget.key，优先用于修改
    name: string
    language: "html"
    content_sha256?: string   // 用于判断预览内容是否过期
  }
  preview: {
    mode: "render"
    title?: string
    viewport: { width: number; height: number; device_pixel_ratio: number }
  }
  element: {
    label: string             // 面向用户的短标签，如 按钮「提交」
    tag: string
    role?: string
    accessible_name?: string
    visible_text?: string
    input?: {
      type?: string
      placeholder?: string
      value_redacted: true
    }
    attributes: Record<string, string>
    selectors: Array<{
      kind: "data-blade-id" | "data-testid" | "id" | "aria" | "text" | "css" | "xpath"
      value: string
      confidence: "high" | "medium" | "low"
    }>
    dom_path: string
    rect: { x: number; y: number; width: number; height: number }
    style: {
      display?: string
      position?: string
      color?: string
      background_color?: string
      font_size?: string
      font_weight?: string
      spacing?: string
    }
  }
  source: {
    snippet?: string           // 源 HTML 片段，裁剪后仍可搜索
    start_line?: number
    end_line?: number
    start_column?: number
    end_column?: number
    search_anchors: string[]   // 源定位失败时的可搜索锚点
    locator_confidence: "high" | "medium" | "low"
  }
  screenshot?: {
    included: boolean           // 作为 image_url 附在同一轮消息中
    note: string                // 非多模态模型可忽略图片
  }
  surroundings: {
    parent_summary?: string
    children_summary?: string[]
    previous_siblings?: string[]
    next_siblings?: string[]
  }
  limits: {
    truncated: boolean
    omitted_sensitive_fields: string[]
  }
}
```

### 4.2 发送文本格式

进入 `pendingContexts` 的 `label` 面向用户，例如：

```text
HTML 选中项：按钮「提交审批」
```

进入 `content` 的正文建议格式：

````markdown
这是用户在右侧 HTML 预览中选中的界面内容。请优先编辑指定文件，并用源 HTML 片段、稳定标记和可见文字定位，不要依赖截图猜测。

## 用户选中
- 文件：`reports/approval.html`
- 元素：按钮「提交审批」
- 位置：x=812, y=684, w=96, h=40
- 源定位：high（源片段可唯一匹配）

## 稳定定位候选
1. data-blade-id="approval-submit-button"（high）
2. role="button" + name="提交审批"（medium）
3. text="提交审批"（medium）

## 源 HTML 片段
```html
<button data-blade-id="approval-submit-button" class="primary-action">提交审批</button>
```

## 周边内容
- 父级：审批表单底部操作区
- 前一个元素：按钮「取消」
- 后一个元素：无

## 原始结构化数据
```json
{ ...HtmlElementSelectionContext... }
```
````

这样文本模型可读，代码模型也可直接复制文件路径、片段和选择器搜索。

## 五、前端模块设计

### 模块 A — HtmlPreview 选择入口

**位置**：`web/apps/web/src/components/preview/HtmlPreview.tsx`

改动：

1. Props 从 `{ content }` 扩展为 `{ content, filePath?, title? }`，由 `PreviewPanel` 传入 `target.key` / `target.title`。
2. 工具栏在“渲染”视图中新增“选择界面内容”按钮。
3. 点击后进入选择模式：
   - 向 iframe 发送 start 消息；
   - 工具栏显示“正在选择，点击预览中的内容”；
   - 提供“取消”按钮；
   - 切换源码/关闭/换文件时取消。
4. 收到 iframe selection 消息后调用 formatter，并写入 `useUiBridgeStore.addPendingContext(activeSessionId, { label, content })`。

### 模块 B — srcDoc 注入选择脚本

**位置建议**：`web/apps/web/src/components/preview/html-selection-script.ts` 或 agent-kit 通用 lib。

`HtmlPreview` 渲染 iframe 时不直接使用原始 `content`，而是构造预览副本：

```ts
const previewHtml = injectHtmlSelectionBridge(content, {
  filePath,
  fileName,
  contentHash,
})
```

注入原则：

- 只改变 iframe `srcDoc`，不改变 `PreviewTarget.content` 和文件内容；
- 在 `</body>` 前插入轻量脚本，找不到 `</body>` 时追加到末尾；
- 脚本监听 host 的 `blade:html-select:start/cancel`；
- 进入选择模式后注册捕获阶段事件：`pointermove`、`click`、`keydown`；
- 点击元素时阻止该次业务点击，采集元素上下文并 `postMessage` 给 parent；
- 退出选择模式后移除覆盖层和事件监听。

### 模块 C — 源 HTML 片段定位

有两种可选实现路径：

#### 路径 1：预注入 source id（推荐）

在注入预览副本前，用轻量 HTML parser 或安全字符串扫描为元素添加仅预览可见的 `data-blade-preview-node="n"`，同时建立 `nodeId -> source range/snippet` 映射。

优点：源定位更准，点击元素可直接回传 nodeId。缺点：实现复杂度较高，需要避免破坏 HTML。

#### 路径 2：点击后用锚点反查源（首版可选）

点击元素后回传 tag、属性、文本、DOM path；host 侧在原始 `content` 中按以下顺序反查：

1. 唯一 `data-blade-id` / `data-testid` / `id`；
2. 唯一短文本；
3. tag + 属性组合；
4. DOM path 辅助；
5. 失败时只提供 search anchors，`locator_confidence=low`。

优点：实现简单，不改写 HTML 结构。缺点：重复元素时定位可能较低。

**建议本期采用路径 2 起步**，同时把数据模型保留 `source.start_line/end_line` 字段，后续可升级路径 1。

### 模块 D — Formatter 与 pending context

**位置建议**：`web/packages/agent-kit/src/react/lib/html-element-selection.ts` 或 web app 本地 lib。

职责：

1. 接收 iframe 回传的渲染元素数据、文件路径、原始 HTML 内容；
2. 反查源片段和行号；
3. 脱敏、裁剪、计算可靠性；
4. 输出 `{ label, content, imageUrl? }` 写入 `pendingContexts`；`imageUrl` 是选中区域截图，发送时成为 `image_url` part。

当前 `pendingContexts` 已足够承载本功能。需要增强的只是用户可见展示：

- 胶囊 label 展示“HTML 选中项：按钮「提交」”；
- hover/展开时显示摘要；
- 删除按钮沿用现有 `ComposerContextPill`。

本期不新增 socket 字段；发送时仍是普通 `message` text part。

## 六、元素定位策略

选择器候选按可靠性排序：

1. `data-blade-id`：最高优先级，鼓励 HTML 生成时主动维护。
2. `data-testid` / `data-cy`：测试标记，可复用。
3. `id`：若唯一且不是随机串，可靠性高。
4. 可访问定位：`role + accessible_name`，适合按钮、输入框、链接。
5. 文本锚点：短文本、按钮文案、label 文案。
6. 源 HTML 片段：用于文件搜索和替换。
7. CSS path / nth-of-type：兜底，可靠性低。
8. XPath：兜底，仅用于辅助说明，不鼓励模型直接依赖。

可靠性等级：

| 等级 | 条件 |
|---|---|
| high | 有唯一稳定属性，或源 HTML 片段可唯一匹配 |
| medium | `role + name`、短文本或属性组合能在当前文件中唯一定位 |
| low | 只能依赖 CSS path、DOM 顺序或宽泛文本 |

## 七、脱敏与裁剪规则

默认采集：

- 文件路径、文件名、内容 hash；
- 标签名、角色、可访问名称、可见文本；
- `data-*`、`aria-*`、`id`、`class`（可裁剪）、`href`（去 query/token）、`type`、`placeholder`；
- rect、关键 computed style；
- 父级/子级/同级摘要；
- 源 HTML 片段或搜索锚点。

默认不采集：

- `password` 输入值；
- 任意 input/textarea 当前 value（除非后续用户明确允许，本期不做）；
- cookie、localStorage、sessionStorage；
- Authorization/token/key/secret/password 等属性值；
- 完整 HTML 文件全文；
- 完整脚本内容。

建议限制：

- 单个上下文序列化后不超过 16KB；
- `visible_text` 不超过 500 字；
- `source.snippet` 不超过 2KB；
- `children_summary` / siblings 各不超过 5 项；
- 超限字段保留 `truncated: true`。

## 八、消息与安全校验

### iframe → host 消息

```ts
interface HtmlElementSelectedMessage {
  __bladeHtmlPreview: true
  type: "html-element-selected"
  requestId: string
  fileKey: string
  payload: {
    tag: string
    visibleText?: string
    accessibleName?: string
    attributes: Record<string, string>
    selectors: Array<{ kind: string; value: string; confidence: string }>
    domPath: string
    rect: { x: number; y: number; width: number; height: number }
    style: Record<string, string>
    surroundings: Record<string, unknown>
  }
}
```

宿主侧校验：

- `event.source === iframe.contentWindow`；
- `requestId` 等于最近一次选择请求；
- `fileKey` 等于当前 `PreviewTarget.key`；
- payload 大小在限制内；
- 只在 active session 存在时加入上下文。

### host → iframe 消息

```ts
{
  __bladeHtmlPreview: true,
  type: "html-select-start" | "html-select-cancel",
  requestId: string,
  fileKey: string,
}
```

## 九、为什么不以截图为主

截图对多模态模型友好，但对文本模型不可用，且难以精确定位 HTML 源片段。本设计把截图作为辅助图片随同一轮消息发送：

- 主数据：结构化文本上下文，进入普通 chat message。
- 辅助数据：选中区域截图作为 `image_url` part；如果模型不支持图片输入，后端会自动忽略图片并保留文本上下文。
- 模型处理原则：先用文件路径、源片段、选择器和文本锚点定位代码，再参考截图理解视觉问题；不要只看图猜。

## 十、测试策略

### 前端单测

- HTML 选中 formatter：输入渲染元素数据 + 原始 HTML，输出 label/content，包含 Markdown 摘要和 JSON。
- 源片段定位：唯一 id、唯一 data 属性、唯一文本、重复文本降级。
- 脱敏：password/value/token/query 参数被移除或标记。
- 裁剪：超长文本、超长 snippet 和子树被截断，`truncated=true`。
- `pendingContexts`：选择结果能加入输入框上下文。

### 组件测试

- `HtmlPreview` 渲染视图显示“选择界面内容”；源码视图不显示或禁用。
- 开启选择模式后显示状态，取消后清理状态。
- 收到 selection 消息后输入框出现上下文胶囊。
- 发送消息后上下文被合并为 text part，并从输入框清除。
- 切换文件 / 关闭预览 / 切换源码时取消选择模式。

### 集成 / 手工验证

1. 启动后端与前端。
2. 打开一个工作区 HTML 文件到右侧预览。
3. 在“渲染”视图点击“选择界面内容”。
4. 选中按钮、卡片、表格单元格各一次。
5. 输入评论“把这里改成绿色主按钮”并发送。
6. 检查模型收到的消息中包含 `[上下文: HTML 选中项...]`，且有文件路径和源 HTML 片段。
7. 使用非多模态模型重复验证，确认模型仍能基于文本上下文定位修改。

## 十一、实施边界

本期做：

- 右侧 HTML 文件预览渲染视图元素选择；
- 结构化文本上下文发送；
- 源 HTML 片段/锚点定位；
- 用户评论合并发送；
- 提示词指导智能体使用 HTML 选中上下文。

本期不做：

- 对运行态应用 URL 预览做完整支持；
- 对任意外部网站强行注入脚本；
- 通用浏览器录制/回放；
- 只基于截图的视觉定位；
- 自动把选中元素映射到 React 组件源码行号（后续可基于 sourcemap / React DevTools 扩展）。


## 八、运行页面测试预览扩展

应用开发 v2 的“测试预览”使用独立端口运行生成的前端页面，宿主页面不能跨源读取 iframe DOM。因此运行页面选择采用页面内 bridge：

1. v2 前端模板在 `main.tsx` 安装 `installPageSelectionBridge()`。
2. 宿主 `VibeCodingPreviewPanel` 工具栏提供“选择界面内容”。
3. 宿主通过 `postMessage` 向 iframe 发送 `blade:startPageElementSelection`。
4. 运行页面内部完成 hover 高亮、点击采集、截图，并回传 `blade:pageElementSelected`。
5. 宿主把回传结果格式化为 `source_kind: "running_page"` 的上下文，加入聊天输入框。

运行页面没有原始 HTML 文件内容，因此上下文不包含源 HTML 片段，而是明确提示智能体根据页面 URL、路由、可见文字、选择器和周边元素到前端源码中搜索定位。
