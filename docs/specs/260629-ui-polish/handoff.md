# UI Polish 重构交接文档

## 背景

基于 `index.html`、`chat.html`、`software_factory_workspace.html` 三个 HTML 原型，对首页、Chat 对话页、Factory V3 工作区进行统一壳层重构。原型设计要求见 `DEVELOPMENT_NOTES.md`。

## 核心目标

1. **统一壳层**：首页、Chat、Factory V3 共享同一侧边栏和 header
2. **统一渲染管线**：Factory V3 复用 Chat 的 artifact/预览渲染系统（之前 Factory V3 用独立的 `ChatTaskSidePanel`，agent 生成的预览无法展示）
3. **右侧文件面板**：原来左侧的文件树移到右侧，采用原型中的「预览 + 浮出文件树」分栏设计

## 已完成的工作

### 新建文件（7 个）
| 文件 | 职责 |
|------|------|
| `components/layout/UnifiedSidebar.tsx` | 统一侧边栏（历史记录 + 搜索 + 底部导航） |
| `components/layout/UnifiedHeader.tsx` | 统一 header（左栏折叠 + 标题 slot + 连接状态 + theme/右栏折叠/用户菜单） |
| `components/layout/UnifiedShell.tsx` | 壳层组合（sidebar + header + children，支持侧边栏折叠） |
| `components/layout/SessionTitleBar.tsx` | 从 GlobalHeader 提取的标题编辑组件 |
| `components/layout/SessionActionDialogs.tsx` | 从 GlobalHeader 提取的对话框（提取技能/生成应用/分享） |
| `components/layout/connection-utils.ts` | 从 GlobalHeader 提取的连接状态工具函数 |
| `components/layout/FilePreviewTab.tsx` | 右侧「文件」tab：左侧预览 + 右侧浮出文件树 |

### 修改文件（5 个）
| 文件 | 变更 |
|------|------|
| `pages/HomePage.tsx` | 使用 UnifiedShell 替代原来的 PanelGroup + HomeSidebar |
| `components/layout/AppShell.tsx` | 使用 UnifiedShell 替代 GlobalHeader + 三列布局，移除 LeftPanel |
| `components/layout/GlobalHeader.tsx` | 提取对话框和连接工具后的简化版（现仍被 Solution 等页面引用） |
| `components/layout/RightPanel.tsx` | 添加 `extraTabs` prop、合并预览+文件为 FilePreviewTab、修复自动折叠逻辑 |
| `pages/AgentBoardProjectPage.tsx` | ChatPanel 改用 RightPanel + extraTabs 替代独立的 ChatTaskSidePanel |

## 未完成 / 需要继续的工作

### 高优先级
1. **原型还原度不够**：当前实现与原型在视觉细节上有差距，需要逐一对照原型的三个 HTML 文件做 pixel-level 调整：
   - 侧边栏的样式细节（间距、字号、图标风格）
   - Header 的布局比例和响应式行为
   - 输入框（composer）与首页输入框的视觉统一
   - 文件树浮出面板的动画和阴影效果

2. **Factory V3 header tabs**：原型中 Factory V3 的 header 有 workspace tabs（对话/任务进度/代码变更/项目文件/预览与发布），当前未实现。需要在 `AgentBoardProjectPage` 中通过 `UnifiedShell` 的 `headerCenter` 传入这些 tabs

3. **首页输入框视觉统一**：`HomeInput` 需要与 `ChatInput` 视觉对齐（问号 hover 显示快捷键提示等）

### 中优先级
4. **Factory V3 完整迁移到 UnifiedShell**：当前只改了 ChatPanel 的右侧面板。整个 `AgentBoardProjectPage` 应该也用 `UnifiedShell` 包裹，让 Factory V3 也有统一侧边栏

5. **清理旧文件**：
   - `HomeSidebar.tsx` — 被 UnifiedSidebar 替代，但 HomePage 可能还有间接引用
   - `SidebarUserFooter.tsx` — 不再使用
   - `GlobalHeader.tsx` — Solution 等其他页面仍引用，需要逐步迁移

6. **LeftPanel 的 SessionDropdown / SessionSettingsMenu**：原来在左侧面板里的会话切换和设置功能，移除左侧面板后这些功能入口丢失了，需要找到新的位置

### 低优先级
7. **右侧文件面板的 pin 按钮图标**：当前用的是 `PanelRight`，原型用的是一个专门的 pin 图标
8. **暗色模式适配**：UnifiedSidebar/Header 的暗色模式需要验证

## 关键设计决策

1. **`RightPanel` 的 `extraTabs` 机制**：Factory V3 通过传入 `extraTabs` 向 Chat 的 RightPanel 注入自己的 tabs（任务进度、项目文件），同时复用 Chat 的 artifact 预览管线。这是让 Factory V3 与 Chat 共享渲染的核心机制

2. **tab id 类型扩展**：`useUiStore` 的 `ActiveRightTab` 是固定 union type（在 agent-kit 包里不能改），所以 `RightPanel` 用了 `localTab` state 来管理 extra tabs 的选中状态，只有已知的 tab id 才同步到 store

3. **自动折叠修复**：`RightPanel` 原来的自动折叠逻辑会在 mount 时强制折叠，导致用户手动展开无效。改为只在 `shouldHideEmptyPreview` 从 false 变为 true 时才折叠

4. **侧边栏折叠**：通过 `UnifiedShell` 内部的 `ImperativePanelHandle` ref 控制，状态通过 props 传给 `UnifiedHeader` 的折叠按钮

## 如何验证

```bash
cd web && pnpm install && pnpm typecheck && pnpm lint
```

启动服务（mock 模式）：
```bash
# .env 中设置 OAUTH_CONFIG_YAML_PATH=configs/oauth_config.mock.yaml
uv run uvicorn blade_agent.server.app:create_app --factory --port 8020
cd web && pnpm dev
```

验证页面：
- `http://localhost:5927/chat` — 首页
- `http://localhost:5927/chat/:sessionId` — 对话页
- `http://localhost:5927/p/:projectId/chat` — Factory V3

## 原型文件

同目录下的 HTML 文件即为原型，可直接在浏览器中打开对照：
- `index.html` — 首页
- `chat.html` — 对话页（也是 Factory V3 的基础骨架）
- `software_factory_workspace.html` — Factory V3 工作区
- `DEVELOPMENT_NOTES.md` — 原型设计约束
