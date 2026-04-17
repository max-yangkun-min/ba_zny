# 实施计划

- [x] 1. Vite 代理配置 + Studio 主题变量
  - vite.config.ts 新增 `/api-registry` 代理到 `localhost:8010`
  - app.css 新增 `.studio` 紫色主题变量
  - _需求：需求 4, 需求 1_

- [x] 2. Arktype Schema 定义
  - `schemas/studio/resource-base.ts` — 基础资源字段
  - `schemas/studio/database.ts` — 数据库（MySQL/PostgreSQL）
  - `schemas/studio/tool.ts` — 工具（MCP/HTTP）
  - `schemas/studio/knowledge.ts` — 知识库（Dify）
  - `schemas/studio/agent.ts` — 外挂智能体（MCP/HTTP）
  - `schemas/studio/scene.ts` — 场景
  - `schemas/studio/env.ts` — 环境变量
  - 在 `index.ts` 中导出所有 schema
  - _需求：需求 3_

- [x] 3. Registry API Client
  - `api/registry.ts` — 通用 CRUD 工厂 + 各模块 API 实例
  - 在 `index.ts` 中导出
  - _需求：需求 4_

- [x] 4. StudioLayout + 路由骨架
  - `StudioPage.tsx` — Studio 入口页，内含子路由 Switch
  - `StudioLayout.tsx` — 顶部 tab 导航 + 子页面容器
  - `App.tsx` 新增 `/studio/:rest*` 路由
  - 各子页面先用占位组件
  - _需求：需求 1_

- [x] 5. 通用布局组件
  - `ResourceListDetailLayout.tsx` — 左右分栏（列表 + 详情）
  - `ResourceCard.tsx` — 通用资源卡片
  - _需求：需求 2_

- [x] 6. 各模块 Mock 页面
  - `databases/DatabasesPage.tsx` — 数据库管理，左右分栏 + Mock 数据
  - `tools/ToolsPage.tsx` — 工具管理，左右分栏 + Mock 数据
  - `knowledge/KnowledgePage.tsx` — 知识库管理，左右分栏 + Mock 数据
  - `agents/AgentsPage.tsx` — 智能体管理，左右分栏 + Mock 数据
  - `skills/SkillsPage.tsx` — 技能管理，左右分栏 + Mock 数据
  - `scenes/ScenesPage.tsx` — 场景管理，卡片网格 + Mock 数据
  - `env/EnvPage.tsx` — 环境变量管理，键值对表格 + Mock 数据
  - _需求：需求 5_
