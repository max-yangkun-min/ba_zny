# 实施计划

- [x] 1. 后端：ui.json 加载 + layout type + session 过滤 + FileWatcher
  - **文件**: `host/solutions/manifest.py`, `host/solutions/model.py`, `server/routes/sessions.py`, `host/sessions/index.py`, `host/workspace/file_watcher.py`
  - **做什么**: SolutionManifest 新增 ui_config 字段；manifest 加载时读取 ui.json；ALLOWED_LAYOUT_TYPES 加 solution-app；list_sessions 新增 solution_id 过滤参数；FileWatcher 对 .ui/ 目录取消隐藏过滤；session detail 序列化时下发 ui_config
  - **完成标准**: 后端测试通过；GET /api/sessions?solution_id=xxx 返回过滤结果；FileWatcher 能检测 .ui/ 下的文件变更
  - **关联决策**: D-01, D-05, D-06, D-07

- [x] 2. 前端：类型定义 + API 层 + 路由骨架
  - **文件**: `web/packages/agent-kit/src/react/types/solution.ts`, `web/packages/agent-kit/src/client/resources/sessions.ts`, `web/apps/web/src/App.tsx`, `web/apps/web/src/layouts/SolutionShell.tsx`
  - **做什么**: LayoutType 枚举加 SolutionApp；SolutionAppUiConfig 和 SolutionAppState 类型定义；listSessionsPaginated 加 solution_id 参数；SolutionShell 路由到 SolutionAppWorkspace；新增 /sol/:solutionId/new 和 /sol/:solutionId 路由
  - **完成标准**: TypeScript 编译通过；路由能匹配到新组件
  - **关联决策**: D-07

- [x] 3. 前端：三栏工作台 + PipelineBar + MetaPanel
  - **文件**: `web/apps/web/src/layouts/solution-app/SolutionAppWorkspace.tsx`, `PipelineBar.tsx`, `MetaPanel.tsx`, `SolutionAppHeader.tsx`, `hooks.ts`
  - **做什么**: useSolutionAppState hook（读取 .ui/state.json + 监听 workspace:files_changed）；三栏布局组件（FileTree | Pipeline+Meta+Preview | Chat）；PipelineBar 四种状态渲染；MetaPanel KV 展示；SolutionAppHeader 品牌信息
  - **完成标准**: 工作台页面能渲染三栏布局；pipeline 和 meta 能根据 .ui/state.json 显示；dark/light 主题正确
  - **关联决策**: D-02, D-03, D-08

- [x] 4. 前端：列表页 + 创建页
  - **文件**: `web/apps/web/src/layouts/solution-app/SolutionAppList.tsx`, `SolutionAppCreate.tsx`, `SolutionAppLayout.tsx`
  - **做什么**: SolutionAppLayout 根据 URL 路由到子页面；列表页调 API 过滤 solution_id 并渲染卡片（含 meta 异步加载）；创建页根据 ui.json 渲染表单，提交创建 session + 上传文件 + 导航到工作台
  - **完成标准**: 列表页展示过滤后的 session；创建页能提交并跳转；dark/light 主题正确
  - **关联决策**: D-04, D-06, D-08

- [x] 5. 智能标书 Solution 配置
  - **文件**: `host/solutions/builtin/smart_bid/solution.yaml`, `ui.json`, `roles/default/role.yaml`, `roles/default/AGENTS.md.j2`
  - **做什么**: 创建 smart_bid solution 目录和完整配置；ui.json 参考 HTML prototype；AGENTS.md.j2 中包含 .ui/state.json 协议说明和 pipeline 步骤定义
  - **完成标准**: 后端能加载 smart_bid solution；前端能展示完整的三页流程
  - **关联决策**: D-01, D-03
