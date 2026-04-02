# 实施计划

## 阶段一：后端代理 + 前端数据层

- [x] 1. 后端：新增 registry 代理路由
  - 创建 `server/src/blade_agent/server/routes/registry.py`
  - 复用现有 `SKILL_REGISTRY_URL` 环境变量（默认 `http://localhost:8765`）
  - 使用 `httpx.AsyncClient` 代理 8 个 GET 接口到 skill_registry
  - 绑定 `get_current_user_id` 鉴权依赖
  - `secrets_json` 字段脱敏
  - 设置 10s 超时，upstream 异常转为 HTTPException
  - 在 `create_app()` 中注册路由
  - _需求：需求 6_

- [x] 2. 前端：修正现有 registry API 路径 + 新增 hooks
  - 修正 `web/packages/core/src/api/registry.ts` 中 TODO 标记的路径，对齐 skill_registry 实际端点
  - 在 API 层添加响应转换（`id: number→string`、`tags: string→string[]`、`config_json→config`）
  - 为各资源 API 添加正确的类型参数（复用 `schemas/studio/` 现有类型）
  - 新增 `hooks/use-registry.ts` 封装 React Query hooks
  - _需求：需求 6_

## 阶段二：左侧全局资源列表

- [x] 3. 新建 GlobalResourcePanel 组件
  - 替代现有 SkillCreatorLeftPanel
  - 搜索框 + 按类别分组的资源列表（工具、数据源、知识库、智能体）
  - 每个类别可折叠/展开，显示计数
  - 每个资源项显示名称、描述、状态标签
  - 点击资源项触发底部面板展开（通过 skill-creator-store 状态联动）
  - _需求：需求 1_

## 阶段三：底部详情面板

- [x] 4. 新建 DetailPanel 组件
  - 固定在中间画布底部，支持拖拽调整高度
  - 根据资源类型（tool/data/knowledge/agent）渲染不同的详情内容
  - 关闭按钮，ESC 关闭
  - 切换选中资源时内容更新
  - _需求：需求 4_

## 阶段四：视图切换 + Markdown 视图

- [x] 5. 改造 SkillCreatorPage 布局和 Header
  - 扩展 `skill-creator-store` 增加 `activeView`、`selectedResource`、`detailPanelOpen` 等状态
  - Header 增加"文本编辑"/"可视化"切换按钮
  - CenterPanel 根据 activeView 切换渲染内容
  - 集成 GlobalResourcePanel 替换左侧面板
  - 集成 DetailPanel 到中间区域底部
  - _需求：需求 5_

- [x] 6. 实现 MarkdownView
  - SKILL.md 文本编辑器区域
  - 底部资源卡片区域：按类别展示当前 skill 已引用的资源
  - 卡片显示名称、类型标签、关键配置摘要
  - 点击卡片触发底部详情面板
  - _需求：需求 2_

## 阶段五：可视化视图

- [x] 7. 安装 React Flow 并实现 FlowView
  - 安装 `@xyflow/react` 依赖
  - 创建 FlowView 组件，集成 React Flow 画布
  - 自定义节点：SkillNode（流程步骤）、ResourceNode（外挂资源）
  - 从 skill-info 数据构建节点和边
  - 画布支持缩放、平移
  - 点击资源节点触发底部详情面板
  - _需求：需求 3_

## 阶段六：集成与优化

- [ ] 8. 集成测试与 UI 打磨
  - 验证完整数据流：前端 → blade-agent → skill_registry
  - 视图切换状态保持
  - 响应式布局适配
  - 加载状态和错误处理
  - _需求：全部_
