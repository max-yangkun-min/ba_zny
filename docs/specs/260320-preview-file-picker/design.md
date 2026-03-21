# 技术设计文档

## 架构概览

在 `PreviewPanel` 组件内添加一个悬浮按钮（FAB），点击后弹出 Popover 浮层显示文件浏览器。文件浏览器采用多级菜单（cascading menu）形式，hover 文件夹时在右侧展开子菜单。

### 数据流

```mermaid
graph LR
    FAB[悬浮按钮] -->|click| Popover
    Popover -->|初始加载| API[GET /api/sessions/:id/ls/.]
    Popover -->|hover 文件夹| API2[GET /api/sessions/:id/ls/:path]
    Popover -->|click 文件| Preview[pushArtifact → PreviewPanel]
```

## 技术栈与选型

- **Popover 实现**：使用 React Portal (`createPortal`) 渲染到 `document.body`，避免被 `overflow: auto` 容器裁剪。FAB 按钮通过 `getBoundingClientRect()` 计算 Popover 位置
- **多级菜单**：自定义递归组件 `FileMenu`，hover 时懒加载子目录内容。子菜单方向智能判断——默认向左展开（因为面板在右侧，空间有限），空间不足时翻转
- **API 复用**：直接使用现有的 `listDir(sessionId, dirPath)` API 和 `apiFetchText` 读取文件内容
- **文件类型推断**：复用 `PhaseFileList.tsx` 中已有的文件类型推断逻辑，提取为共享的 `openFileInPreview` 工具函数，同时让 `PhaseFileList` 和 Socket artifact 处理统一引用，减少逻辑分叉

## 需要修改的文件清单

| 文件 | 操作 | 说明 |
|------|------|------|
| `web/apps/web/src/components/preview/FileBrowserFab.tsx` | 新建 | FAB 按钮 + Portal Popover + 递归文件菜单 |
| `web/apps/web/src/components/preview/open-file.ts` | 新建 | 共享的文件打开逻辑（从 PhaseFileList 提取） |
| `web/apps/web/src/components/preview/PreviewPanel.tsx` | 修改 | 引入 FileBrowserFab，放在内容区右下角 |
| `web/apps/web/src/components/ship-attack/center/PhaseFileList.tsx` | 修改 | 复用 open-file.ts 中的共享逻辑 |

## 组件设计

### FileBrowserFab

```
┌─────────────────────────────┐
│  PreviewPanel               │
│  ┌─────────────────────────┐│
│  │ Tab bar                 ││
│  ├─────────────────────────┤│
│  │                         ││
│  │  Preview Content        ││
│  │                         ││
│  │                    [📁] ││  ← FAB 按钮（右下角，fixed in content area）
│  └─────────────────────────┘│
│                              │
│  ┌────────┐                  │  ← Portal 渲染到 body，
│  │Popover │                  │    通过 getBoundingClientRect 定位
│  │┌──────┐│                  │
│  ││ file ││                  │
│  ││ dir ▸├┤→ sub-menu        │  ← 子菜单默认向左展开
│  ││ file ││                  │
│  │└──────┘│                  │
│  └────────┘                  │
└─────────────────────────────┘
```

### 多级菜单交互

- 根目录在 Popover 打开时自动加载（调用 `listDir(sessionId, ".")`）
- 文件夹项带有 `▸` 箭头指示符，文件和文件夹使用不同图标区分
- hover 文件夹时：在当前菜单侧面弹出子菜单，懒加载子目录内容（带 loading 状态）
- 子菜单默认向左展开（右侧面板空间有限），空间不足时向右翻转
- 子菜单支持无限嵌套
- 鼠标移出文件夹及子菜单区域时，子菜单关闭（带 150ms 延迟防抖，避免鼠标移动时意外关闭）
- 点击文件时：调用 `openFileInPreview()` 打开预览，同时关闭 Popover
- Session 切换时自动关闭 Popover 并清空缓存的目录数据
- 加载失败时显示错误提示（区别于空目录）

### openFileInPreview 工具函数

从 `PhaseFileList.tsx` 中提取文件打开逻辑为独立函数：

```typescript
async function openFileInPreview(
  sessionId: string,
  filePath: string,
  fileName: string,
  pushArtifact: (target: PreviewTarget) => void,
): Promise<void>
```

根据文件扩展名推断类型，构造 `PreviewTarget` 并调用 `pushArtifact`。

## 测试策略

- 手动测试：验证 Popover 弹出/关闭、多级菜单展开/收起、文件预览打开
- 边界情况：空目录、深层嵌套目录、无 session 时按钮不显示、加载失败错误提示、session 切换时 Popover 关闭

## 安全考虑

- 后端 `list_dir` 已有路径遍历防护（`resolved.relative_to(sandbox)`）
- 后端已过滤隐藏文件（`.` 开头的文件）
- 前端无需额外安全处理
