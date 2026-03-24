# 实施计划

- [x] 1. 代码块按钮修复 (#200)
  - 给 MessageBubble.tsx 中 2 处 Streamdown 添加 `controls={{ code: true }}`
  - 给 PlanVisualization.tsx 中 1 处 Streamdown 添加 `controls={{ code: true }}`
  - _需求：需求 3_

- [x] 2. 侧边栏改造 — SessionDropdown 组件 (#191)
  - 创建 SessionDropdown.tsx：折叠按钮 + 浮动会话列表菜单
  - 复用现有 SessionListItem 组件
  - 支持新建会话、切换会话、点击外部关闭
  - _需求：需求 1_

- [x] 3. 侧边栏改造 — FileTree 组件 (#191)
  - 创建 FileTree.tsx：树状目录结构，懒加载
  - 调用 sessionsApi.listDir() 获取目录内容
  - 点击文件调用 openFileInPreview()
  - 空状态提示
  - _需求：需求 1_

- [x] 4. 侧边栏改造 — LeftPanel 重构 (#191)
  - 重构 LeftPanel.tsx：顶部 SessionDropdown + 下方 FileTree
  - 删除 FileBrowserFab.tsx 及其在 CenterPanel 中的引用
  - _需求：需求 1_

- [x] 5. WebDAV 前端配置层 (#192)
  - 创建 webdav-dev-plugin.ts（Vite 插件，模拟 WebDAV）
  - 创建 webdav-config.ts（读写配置 + localStorage 降级）
  - 创建 config-store.ts（Zustand store 管理后端 URL）
  - 注册 Vite 插件，配置 /frontend_config 端点
  - _需求：需求 4_

- [x] 6. 动态后端 URL 接入 (#192)
  - 修改 API client 使用动态 base URL
  - 修改 Socket.IO 连接使用动态 URL
  - 添加 UI 入口允许修改后端 URL
  - _需求：需求 4_

- [x] 7. Tiptap 依赖安装与 ChatInput 基础迁移 (#193)
  - 安装 Tiptap 依赖包
  - 将 textarea 替换为 Tiptap Editor
  - 保留图片上传、模式切换、发送按钮等外部 UI
  - _需求：需求 2_

- [x] 8. Slash Command 迁移到 Tiptap (#193)
  - Slash command 逻辑已在任务 7 的 keydown handler 中实现
  - 保留了现有 SlashCommandMenu 组件和 filterSkills 逻辑
  - _需求：需求 2_

- [x] 9. @ 文件引用 Mention Extension (#193)
  - 创建 file-mention.ts Tiptap extension
  - 创建 FileCompletionMenu.tsx 补全菜单
  - 实现目录层级导航、隐藏文件过滤
  - Mention 节点渲染为 pill/tag
  - _需求：需求 2_

- [x] 10. @ 引用序列化与发送集成 (#193)
  - Mention 节点序列化为 backtick 包裹路径
  - 集成到 buildMessageContent 流程
  - 验证 tag 原子删除、自动空格
  - _需求：需求 2_
