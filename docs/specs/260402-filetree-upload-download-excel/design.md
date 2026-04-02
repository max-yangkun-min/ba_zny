# 技术设计

## 架构概览

三个功能分别涉及前后端不同层次的修改：

```
上传功能:  FileTree 工具栏按钮 → 新 API uploadFile() → 后端 POST multipart 接口
下载功能:  FileNode hover 下载按钮 → 浏览器原生下载 (已有 read_file 接口)
Excel预览: open-file.ts 路由 → 新 ExcelPreview 组件 → PreviewTarget 新增 "excel" 类型
```

## 修改清单

### 后端（Python）

| 文件 | 修改 |
|------|------|
| `server/src/blade_agent/server/routes/sessions.py` | 新增 `POST /{session_id}/upload/{dir_path:path}` multipart 上传接口 |

### 前端（TypeScript/React）

| 文件 | 修改 |
|------|------|
| `web/packages/core/src/stores/ui-store.ts` | `PreviewTarget.type` 联合类型新增 `"excel"` |
| `web/packages/core/src/api/sessions.ts` | 新增 `uploadFile()` API 函数 |
| `web/apps/web/src/components/workspace/FileTree.tsx` | 添加上传按钮（工具栏）、下载按钮（FileNode hover） |
| `web/apps/web/src/components/layout/LeftPanel.tsx` | 工作区标题行添加上传按钮触发器 |
| `web/apps/web/src/components/preview/open-file.ts` | Excel 扩展名路由到 `"excel"` 类型 |
| `web/apps/web/src/components/preview/PreviewPanel.tsx` | 新增 `ExcelPreview` 懒加载和 case 分支 |
| `web/apps/web/src/components/preview/ExcelPreview.tsx` | **新建** - Excel 预览组件（参考 multi-agent 实现） |

## 详细设计

### 1. 文件上传

#### 后端接口

```python
@router.post("/{session_id}/upload/{dir_path:path}")
async def upload_files(
    session_id: str,
    dir_path: str,
    files: list[UploadFile],
    user_id: str = Depends(get_current_user_id),
):
    """Upload files to a directory under a session's sandbox."""
```

- 使用 FastAPI 的 `UploadFile` 接收 multipart 文件
- 路径安全校验（防止目录遍历）
- 自动创建目标目录
- 返回上传成功的文件列表

#### 前端 API

```typescript
// sessions.ts
export async function uploadFiles(
  sessionId: string,
  dirPath: string,
  files: FileList | File[],
): Promise<{ uploaded: string[] }>
```

使用 `FormData` + `fetch`，不设置 Content-Type（让浏览器自动生成 boundary）。

#### UI 交互

在 `LeftPanel.tsx` 的"工作区"标题行右侧添加上传图标按钮。点击后触发隐藏的 `<input type="file" multiple>` 文件选择器。

上传目标路径：取 FileTree 中当前最深层展开的文件夹路径。如果没有展开任何文件夹，上传到根目录 `.`。

上传完成后通过 `queryClient.invalidateQueries` 刷新文件树。

### 2. 文件下载

在 `FileNode` 组件中，hover 时在文件名右侧显示下载图标按钮。点击后构造 `getAuthedUrl()` 文件 URL，创建临时 `<a>` 元素触发浏览器下载。

文件夹节点（`FolderNode`）不显示下载按钮。

### 3. Excel 预览

#### PreviewTarget 扩展

`ui-store.ts` 中 `PreviewTarget.type` 联合类型新增 `"excel"`。

#### 路由

`open-file.ts` 中新增 Excel 扩展名集合 `EXCEL_EXTS = new Set(["xlsx", "xls", "xlsm", "xlsb"])`，匹配时 push `{ type: "excel", content: fileUrl, title: fileName, key: filePath }`。

#### ExcelPreview 组件

从 multi-agent 的 `excel-file-renderer.tsx` 迁移核心逻辑，适配本项目的样式体系：

- **双引擎解析**：`.xls` 用 `xlsx-js-style`，`.xlsx` 用 `exceljs`
- **样式渲染**：背景色、字体色、加粗/斜体/下划线、对齐、边框
- **合并单元格**：merge map 追踪主从单元格
- **多 sheet**：选项卡切换
- **列宽**：按原始文件列宽比例
- **主题色**：Office 2013+ 标准主题色映射 + tint 计算

去掉 multi-agent 中的 `useFileDownload`、`FileNameWithTooltip`、`Tooltip` 等外部依赖，保持组件自包含。Props 简化为 `{ src: string; title?: string }`，其中 `src` 为带 auth token 的文件 URL。

## 依赖新增

```json
// web/apps/web/package.json
"exceljs": "^4.4.0",
"xlsx-js-style": "^1.2.0"
```

## Edge Cases 处理（基于 Codex 审查整合）

### 上传
- **空文件列表**：后端校验 `files` 非空，否则返回 400
- **同名文件**：直接覆盖（workspace 是临时工作区，非用户永久存储）
- **文件大小**：单文件上限 100MB，后端通过 chunk 读取避免内存溢出
- **路径安全**：复用已有 `resolved.relative_to(sandbox)` 校验模式
- **部分失败**：返回成功和失败的文件列表，不回滚已成功的

### 下载
- **后端**：Excel/二进制文件需确保 `read_file` 接口返回 `FileResponse`（非 `PlainTextResponse`）。在已有的 MIME 检测中补充 Excel MIME 类型识别

### Excel 预览
- **加密/损坏文件**：catch 解析异常，显示"无法预览此文件"+ 提供下载按钮
- **扩展名匹配**：统一 `.toLowerCase()` 处理，不支持复合扩展（如 `.xlsx.gz`）
- **大文件**：解析在主线程执行（与 multi-agent 一致），暂不引入 Web Worker

## 测试策略

- 后端：手动测试上传接口（multipart）
- 前端：浏览器端到端验证上传、下载、Excel 预览
- 通过 browser automation 工具进行页面级验证
