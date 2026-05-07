# 技术设计：PPT 预览与下载

## 架构概览

本次能力调整为 **host / web** 主导，不再新增服务端派生预览资源。总体思路：

1. `host` 继续负责在 artifact 事件里给出稳定的 PPT MIME / binary 识别；
2. `server` 继续沿用现有 `GET /api/sessions/{session_id}/files/{file_path}` 文件读取接口，不新增 `/previews/presentation/...` 路由；
3. `web` 新增基于 `@jvmr/pptx-to-html` 的 `PptPreview`，直接拉取原始 `.pptx` 文件为 `ArrayBuffer`，在浏览器内解析成一组 HTML slide 并顺序展示。

```mermaid
flowchart LR
    A[Workspace / Tool output PPTX] --> B[session-file-preview helper]
    B -->|type=ppt| C[pushArtifact / setActivePreview]
    C --> D[PreviewPanel]
    D --> E[PptPreview]
    E --> F[/api/sessions/:sid/files/:path/]
    F --> G[ArrayBuffer]
    G --> H[pptxToHtml]
    H --> I[HTML slides]
    I --> J[preview viewport]
```

核心取舍：

- 预览实现改为**纯前端解析/渲染**，不再依赖 LibreOffice、Docker sandbox 或远端转换服务。
- 稳定支持对象聚焦 `.pptx`；`.ppt` 老格式只保留下载兜底与清晰提示。
- 下载入口与预览入口仍分离，但两者都指向原始文件 URL。

## 依赖选择

本次采用 `@jvmr/pptx-to-html` 作为浏览器端解析/渲染库，原因：

- 官方 README 明确提供浏览器端 `pptxToHtml(arrayBuffer)` 用法
- MIT 许可，适合直接纳入仓库依赖
- 返回结果直接是 HTML 字符串数组，接入 Preview 面板成本低
- 对文本、图片、表格、基础图表等常见内容已有浏览器端支持，符合本期纯前端方案边界

参考：

- npm: `@jvmr/pptx-to-html`

## 关键设计

### 1. 不新增服务端 PPT 预览路由

此前方案中的：

```text
GET /api/sessions/{session_id}/previews/presentation/{file_path:path}
```

全部撤回。原因：

- 该方案本质仍依赖服务端转换环境
- 会引入缓存、失效、运行时依赖、部署复杂度等额外问题
- 与“纯前端解析渲染”的新决策相冲突

新的协议约束：

- 前端只使用既有 `GET /api/sessions/{session_id}/files/{file_path}` 读取原始文件
- `read_file()` 继续把 `.pptx` / `.ppt` 视作二进制文件返回 `FileResponse`

### 2. Host 层继续补齐 PPT MIME / binary 识别

`artifact:created` 自动打开链路仍依赖 host 提供稳定的 `content_type`。

需要保留：

- `host/src/blade_agent/host/tool_host/_artifact_helpers.py`

职责：

1. `infer_content_type()` 为 `.pptx` / `.ppt` 提供 fallback：
   - `.pptx` → `application/vnd.openxmlformats-officedocument.presentationml.presentation`
   - `.ppt` → `application/vnd.ms-powerpoint`
2. `is_binary_artifact()` 把 PPT 纳入 binary 范围

这样 artifact 自动打开时，前端能够像对待 `pdf/docx/excel` 一样识别它是正式文件类型。

### 3. 前端统一文件预览分发 helper

继续使用共享 helper：

- `web/packages/core/src/lib/session-file-preview.ts`

但 `ppt` 目标的语义改为：

```ts
{
  type: "ppt",
  content: getAuthedUrl(`/api/sessions/${sessionId}/files/${encodeURIComponent(filePath)}`),
  sourceUrl: getAuthedUrl(`/api/sessions/${sessionId}/files/${encodeURIComponent(filePath)}`),
  title: fileName,
  key: filePath,
}
```

也就是：

- `content` 不再是“派生 PDF URL”
- `content` 直接就是原始 PPT 文件 URL
- `sourceUrl` 保留给下载按钮，便于 `PptPreview` 组件表达更清晰

这样文件树、`ToolCallBlock`、artifact 自动打开、业务文件卡片都共享同一条链路。

### 4. `PptPreview` 在浏览器内完成解析与渲染

新增 / 改造：

- `web/apps/web/src/components/preview/PptPreview.tsx`

职责：

1. 拉取原始 PPT 文件 URL，读取为 `ArrayBuffer`
2. 调用 `pptxToHtml(buffer)` 生成 HTML 字符串数组
3. 解析每页 slide 的原始尺寸，并通过 CSS `transform: scale(...)` 做适配展示
4. 按页顺序渲染所有 slide，交由用户滚动浏览
5. 工具栏提供：
   - `下载原文件`
   - `页数信息`

这里继续保留单独的 `ppt` 预览类型，而不是复用 `pdf`，原因变成：

- 预览内容不再是 PDF，而是由前端库生成的 HTML slide 视图
- `.ppt` 需要特定错误提示
- 下载按钮始终面向原始文件

### 5. 响应式尺寸与渲染策略

为减少文字换行和版式漂移，`PptPreview` 采用“解析一次原始尺寸，再用 CSS 缩放”的策略：

1. `ResizeObserver` 监听当前预览容器宽度
2. `pptxToHtml()` 保持 slide 原始布局尺寸，不随面板宽度反复重排
3. 运行时按容器宽度计算缩放比例
4. 通过 `transform: scale(...)` 让每一页适配当前面板宽度

这会让 PPT 预览在桌面与较窄布局里都更稳定，同时避免随着面板尺寸变化反复解析整份文稿带来的排版漂移。

### 6. `.ppt` 老格式只做明确降级

纯前端库本期只稳定支持 `.pptx`。因此：

- 当扩展名是 `.ppt` 时，`PptPreview` 直接进入错误态
- 错误态文案明确说明“当前仅支持 `.pptx` 在线预览”
- 同时保留下载原文件按钮

这比“尝试解析然后报一串莫名异常”更可控。

### 7. Socket artifact 自动打开仍识别为 `ppt`

`web/packages/core/src/api/socket.ts` 保持 `resolveArtifactType()` 对以下类型返回 `ppt`：

- `ppt`
- `pptx`
- `application/vnd.openxmlformats-officedocument.presentationml.presentation`
- `application/vnd.ms-powerpoint`

`handleArtifact()` 改为：

- `content = fileUrl`
- `sourceUrl = fileUrl`

也就是说，artifact 自动打开时，PPT 仍进入专属预览标签，但不再走预览 PDF 路由。

## 文件清单

### 后端 / Host

| 文件 | 变更 | 说明 |
|------|------|------|
| `host/src/blade_agent/host/tool_host/_artifact_helpers.py` | 修改 | 补齐 `.pptx/.ppt` 的 MIME fallback 与 binary 判定 |
| `server/src/blade_agent/server/routes/sessions.py` | 修改 | 保留 PPT 二进制文件响应；不新增 preview 路由 |

### 前端 core

| 文件 | 变更 | 说明 |
|------|------|------|
| `web/packages/core/src/stores/ui-store.ts` | 修改 | `PreviewTarget` 保留 `type: "ppt"` 与 `sourceUrl?: string` |
| `web/packages/core/src/api/socket.ts` | 修改 | artifact 自动打开时直接使用原始文件 URL |
| `web/packages/core/src/components/chat/ToolCallBlock.tsx` | 修改 | 文件路径链接复用共享 preview helper |
| `web/packages/core/src/lib/session-file-preview.ts` | 修改 | `ppt` 的 `content/sourceUrl` 都指向原始文件 URL |
| `web/packages/core/src/index.ts` | 修改 | 继续导出共享 preview helper |

### 前端 app

| 文件 | 变更 | 说明 |
|------|------|------|
| `web/apps/web/package.json` | 修改 | 新增 `@jvmr/pptx-to-html` 依赖 |
| `web/apps/web/src/components/preview/open-file.ts` | 修改 | 继续复用 core helper |
| `web/apps/web/src/components/preview/PreviewPanel.tsx` | 修改 | `case "ppt"` → `PptPreview` |
| `web/apps/web/src/components/preview/PptPreview.tsx` | 修改 | 浏览器内解析 `.pptx` 并顺序渲染全部 slide，提供下载 |
| `web/apps/web/src/components/ship-attack/right/FileCard.tsx` | 修改 | 通用文件卡片复用共享 helper |
| `web/apps/web/src/components/ship-attack/center/FilePreviewDialog.tsx` | 修改 | 与正式 `PptPreview` 组件对齐 |

## 协议与数据契约

### PreviewTarget 形态

```ts
interface PreviewTarget {
  type: "ppt"
  content: string   // 原始 ppt/pptx 文件 URL
  sourceUrl?: string
  title?: string
  key?: string
}
```

约定：

- `type === "ppt"` 时，`content` 表示“原始文件 URL”，由前端组件自行解析
- `.pptx` 进入在线预览
- `.ppt` 进入清晰降级态

## 错误与降级

`PptPreview` 需要区分至少两类错误：

1. **格式不支持**
   - 典型场景：`.ppt`
   - 文案：当前仅支持 `.pptx` 在线预览

2. **解析失败**
   - 典型场景：文件损坏、结构异常、包含库暂不支持的元素
   - 文案：PPTX 预览暂时不可用

两类错误都必须保留“下载原文件”入口。

## 测试策略

### 后端

- `tests/test_server_session_file_routes.py`
  - 校验 `GET /files/...` 对 `.pptx` 继续返回二进制文件响应
- `tests/test_artifact_helpers.py`
  - `infer_content_type()` 对 `.pptx/.ppt` 的 fallback
  - `is_binary_artifact()` 对 PPT 返回 `True`

### 前端

- `web/packages/core/src/lib/session-file-preview.test.ts`
  - `ppt` 目标应直接指向原始文件 URL
- `pnpm typecheck`
  - 确保 `PptPreview`、`PreviewPanel`、`socket.ts` 等改动通过类型检查
- 视情况补充手工验证
  - 选择一个真实 `.pptx` 文件，验证多页顺序展示、下载原文件、`.ppt` 降级提示

## 风险与限制

1. **只稳定支持 `.pptx`**：旧 `.ppt` 老格式本期不做浏览器端解析。
2. **保真度不是像素级**：动画、转场、SmartArt、音视频、复杂图表等高级元素可能不完整。
3. **内存开销在前端**：大体积 `.pptx` 会把 ZIP 解压与图片解码压力放到浏览器端。
4. **字体依赖浏览器环境**：文档中未嵌入的字体会按运行环境可用字体回退。
