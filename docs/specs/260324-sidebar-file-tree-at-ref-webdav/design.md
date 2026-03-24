# 技术设计

## 概览

4 个需求按复杂度排序实施：#200（修复）→ #191（侧边栏改造）→ #192（WebDAV）→ #193（@ 引用 + Tiptap 迁移）。

## 需求 3 - 代码块按钮修复 (#200)

### 方案

给所有 `<Streamdown>` 组件添加 `controls={{ code: true }}` prop，启用内置 copy/download 按钮。

### 修改文件

- `web/packages/core/src/components/chat/MessageBubble.tsx` — 2 处 Streamdown 组件
- `web/packages/core/src/components/plan/PlanVisualization.tsx` — 1 处 Streamdown 组件

---

## 需求 1 - 侧边栏改造 (#191)

### 架构

```
LeftPanel.tsx (重构)
├── SessionDropdown (新组件)
│   ├── 触发按钮: "▶ 历史对话 (N)"
│   └── 浮动菜单 (Popover)
│       ├── SessionListItem[] (复用)
│       └── "+ 新建会话" 按钮
└── FileTree (新组件)
    ├── 树状目录结构
    ├── 懒加载子目录
    └── 点击文件 → openFileInPreview()
```

### 交互细节

- 顶部折叠按钮：点击展开浮动下拉菜单，再次点击或点击外部关闭
- 文件树：复用 `sessionsApi.listDir()` API，目录展开/折叠状态本地管理
- 点击文件调用 `openFileInPreview()` 打开预览
- 删除 `FileBrowserFab.tsx` 及其引用

### 修改文件

- `web/apps/web/src/components/layout/LeftPanel.tsx` — 重构
- 新建 `web/apps/web/src/components/session/SessionDropdown.tsx`
- 新建 `web/apps/web/src/components/workspace/FileTree.tsx`
- 删除 `web/apps/web/src/components/preview/FileBrowserFab.tsx`
- `web/apps/web/src/components/layout/CenterPanel.tsx` — 移除 FAB 引用

---

## 需求 4 - WebDAV 前端配置持久化 (#192)

### 架构

参考 `~/code-space/multi-agent` 的实现模式：

```
web/apps/web/
├── src/lib/webdav-config.ts        — WebDAV 读写 + localStorage 降级
├── src/stores/config-store.ts      — Zustand store 管理后端 URL
├── vite-plugins/webdav-dev-plugin.ts — 开发环境模拟 WebDAV
└── vite.config.ts                  — 注册 WebDAV 插件
```

### 数据流

1. 启动时：`readConfig()` 从 `/frontend_config/settings.json` 读取后端 URL
2. WebDAV 不可用 → 降级读 localStorage
3. 用户修改后端 URL → `writeConfig()` 写入 WebDAV + localStorage 备份
4. API client 和 Socket.IO 使用动态后端 URL 而非硬编码 proxy

### MVP 配置结构

```json
{
  "backendUrl": "http://localhost:8927"
}
```

### 修改文件

- 新建 `web/apps/web/vite-plugins/webdav-dev-plugin.ts`
- 新建 `web/apps/web/src/lib/webdav-config.ts`
- 新建 `web/apps/web/src/stores/config-store.ts`
- `web/apps/web/vite.config.ts` — 注册插件
- `web/packages/core/src/api/client.ts` — 动态 base URL
- UI 入口暂放侧边栏底部或 header

---

## 需求 2 - @ 运算符引用文件 (#193)

### 技术选型：Tiptap

选择 Tiptap 而非 Lexical，原因：
- 社区最大（35.8K stars），文档成熟
- `@tiptap/extension-mention` 原生支持 mention 节点（原子删除、自定义渲染）
- `@tiptap/suggestion` 提供补全弹窗基础设施
- React 19 兼容

### 架构

```
ChatInput.tsx (重写)
├── Tiptap Editor
│   ├── StarterKit (基础文本编辑)
│   ├── Mention Extension (@ 文件引用)
│   │   ├── suggestion config → FileCompletionMenu
│   │   └── renderHTML → pill/tag 样式
│   └── SlashCommand Extension (自定义，迁移现有 / 菜单)
├── ImageUpload (保留现有逻辑)
└── ActionBar (保留模式切换、发送按钮)
```

### 关键实现

1. **Mention 节点**：`type: 'fileMention'`，存储 `{ path, name }`
2. **补全数据源**：调用 `sessionsApi.listDir()` + 递归展开
3. **过滤规则**：排除 `.` 开头的隐藏文件
4. **序列化**：发送时 mention 节点序列化为 `` `path/to/file` `` 格式
5. **Slash Command**：自定义 Tiptap extension 替代现有 regex 检测

### 新增依赖

```
@tiptap/react @tiptap/starter-kit @tiptap/extension-mention @tiptap/suggestion @tiptap/pm
```

### 修改文件

- `web/packages/core/src/components/chat/ChatInput.tsx` — 重写为 Tiptap
- 新建 `web/packages/core/src/components/chat/extensions/file-mention.ts`
- 新建 `web/packages/core/src/components/chat/extensions/slash-command.ts`
- 新建 `web/packages/core/src/components/chat/FileCompletionMenu.tsx`
- `web/packages/core/package.json` — 添加 Tiptap 依赖

---

## 测试策略

- #200：手动验证代码块 copy/download 按钮
- #191：手动验证侧边栏布局和文件树交互
- #192：手动验证 WebDAV 读写 + localStorage 降级
- #193：手动验证 @ 补全、tag 渲染、原子删除、消息发送格式
- 所有变更：TypeScript 类型检查 + Biome lint
