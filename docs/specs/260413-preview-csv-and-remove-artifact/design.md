# 技术设计

## 架构概览

本次变更跨 **host** 与 **web** 两个模块，不涉及 server/core 协议层。事件链路保持现状（`Write` → `artifact:created` → SocketBridge 转发 → 前端 `pushArtifact()` → `PreviewPanel` 渲染）。

```mermaid
flowchart LR
    LLM -->|Write tool| FileToolProvider
    FileToolProvider -->|emit| ArtifactEvent[artifact:created]
    ArtifactEvent --> SocketBridge
    SocketBridge -->|sio.emit| FE[Frontend socket.ts]
    FE -->|resolveArtifactType| Type{type?}
    Type -->|csv 新增| CsvPreview
    Type -->|excel| ExcelPreview
    Type -->|markdown/html/...| Other
    FE -->|pushArtifact| UiStore
    UiStore -->|rightPanelCollapsed=false<br/>activeRightTab=preview| PreviewPanel
```

## 关键决策对照

- **D-01**：删除 Artifact 工具。删除点：
  - `host/src/blade_agent/host/tool_host/builtin.py` 中 `Artifact` ToolSpec 与 `call_tool()` 中的 `if local_name == "Artifact"` 分支
  - `tests/test_tool_providers.py` 中针对 `Artifact` 工具直接调用的用例
  - `web/packages/core/src/components/chat/display-utils.ts` 中的 `Artifact` 映射
  - 保留事件名 `artifact:created` 不动（Write 在用，重命名得不偿失）
  - 保留 `tests/test_tool_providers.py` 中"Write 工具调用会自动发出 artifact:created 事件"用例（这是 D-02 的护栏）

- **D-02**：保持 Write → preview 自动打开链路不动。
  - `pushArtifact()` 中 `rightPanelCollapsed: false, activeRightTab: "preview"` 的副作用保留
  - 删除 Artifact 后，需补一条端到端测试或确保现有 Write 测试仍覆盖该链路

- **D-03**：CSV 独立 `csv` 类型，独立 `CsvPreview` 组件。
  - 不复用 ExcelPreview：避免把文本内容封装成 blob URL 的转换，且 CSV 没有样式/合并单元格需求
  - PreviewTarget union 增加 `csv`：`{ type: "csv", content: string, title?: string, key?: string }`

- **D-04**：CSV 组件能力边界：
  - 解析：`papaparse`（添加到 `web/apps/web/package.json`）
  - 渲染：原生 `<table>` + Tailwind 样式
  - 能力：表头加粗 + 斑马纹 + `overflow-auto` 双向滚动 + 自适应列宽（浏览器默认 `auto`）
  - 不做：虚拟滚动、筛选排序、列宽拖拽（留增量）
  - 失败兜底：`papaparse` 抛错或解析后无任何行 → fallback 到纯文本（复用 `<pre>`）

## 文件清单

### 删除/修改

| 文件 | 操作 | 说明 |
|------|------|------|
| `host/src/blade_agent/host/tool_host/builtin.py` | 修改 | 删除 `Artifact` ToolSpec（第 130-147 行）和 `call_tool` 中的 Artifact 分支（第 221-251 行附近） |
| `tests/test_tool_providers.py` | 修改 | 删除"Artifact 工具直接调用"用例（第 638-670 行附近）；保留"Write 自动发出 artifact:created"用例 |
| `web/packages/core/src/components/chat/display-utils.ts` | 修改 | 删除 `Artifact` → "创建产物" 的映射 |
| `web/packages/core/src/stores/ui-store.ts` | 修改 | `PreviewTarget` 类型 union 增加 `"csv"`（第 33 行附近） |
| `web/packages/core/src/api/socket.ts` | 修改 | `resolveArtifactType` 增加 `text/csv`、`csv` 分支返回 `"csv"` |
| `web/apps/web/src/components/preview/PreviewPanel.tsx` | 修改 | 在 switch 中增加 `case "csv"` 分支 |
| `web/apps/web/package.json` | 修改 | 添加 `papaparse` 与 `@types/papaparse` 依赖 |

### 新增

| 文件 | 说明 |
|------|------|
| `web/apps/web/src/components/preview/CsvPreview.tsx` | CSV 表格预览组件 |

## 数据契约

### PreviewTarget 类型扩展

```typescript
type PreviewTarget = {
  type: "file" | "markdown" | "image" | "url" | "html" | "diff" | "pdf" | "docx" | "card" | "excel" | "csv"
  // ... 其余字段保持不变
}
```

### CsvPreview 组件接口

```typescript
interface CsvPreviewProps {
  content: string
  title?: string
}
```

### 后端 content_type 行为

`_infer_content_type(Path("foo.csv"))` 返回 `"text/csv"`（依赖 Python `mimetypes.guess_type` 的内置映射，无需修改后端）。

`_is_binary_artifact` 对 CSV 返回 `False`（CSV 不在 `_BINARY_ARTIFACT_EXTENSIONS` 集合），`Write` 在发 `artifact:created` 时会带上完整 CSV 文本作为 `content`。

## 测试策略

- **后端**：`tests/test_tool_providers.py` 删除 Artifact 用例，保留 Write→artifact 用例。运行 `uv run pytest tests/test_tool_providers.py tests/test_server_bridge.py`。
- **前端 typecheck**：`cd web && pnpm typecheck`
- **前端 lint**：`cd web && pnpm lint`
- **手动验收**：启动 server + web，在 chat 中让 LLM 写一个 CSV 文件，确认 preview 自动打开且以表格渲染。验证带引号、内嵌逗号的字段。

## 风险与权衡

- `papaparse` 增加 ~50KB 前端体积。可接受：CSV 是高频业务场景。
- 不复用 ExcelPreview 牺牲了一份"统一表格组件"的整洁度，但避免了在 ExcelPreview 中分支 CSV 文本/Excel URL 两种 src，长期更易维护。
- 删除 Artifact 后若 LLM 历史会话引用了该工具名，会得到"unknown tool"错误。本项目未发布、无线上历史，可接受。
