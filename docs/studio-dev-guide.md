# Studio 模块开发指南

Studio（`/studio`）是 BladeAI 的构建态界面，用于管理 Skill 依赖的外挂设施。各模块由不同开发者负责，本文档说明修改入口。

## 目录结构速查

```
web/packages/core/src/
├── schemas/studio/          # 数据结构定义（Arktype）
│   ├── resource-base.ts     # 基础字段（id, name, description, tags）
│   ├── database.ts          # 数据库：MySQL/PostgreSQL config
│   ├── tool.ts              # 工具：MCP/HTTP config
│   ├── knowledge.ts         # 知识库：Dify config
│   ├── agent.ts             # 外挂智能体：MCP/HTTP config
│   ├── scene.ts             # 场景
│   └── env.ts               # 环境变量
└── api/
    └── registry.ts          # skill_registry API client（CRUD 工厂）

web/apps/web/src/components/studio/
├── StudioLayout.tsx                 # 顶部 tab 导航（增删 tab 改这里）
├── ResourceListDetailLayout.tsx     # 通用左右分栏布局
├── ResourceCard.tsx                 # 通用资源卡片
├── databases/DatabasesPage.tsx      # 数据库页面
├── tools/ToolsPage.tsx              # 工具页面
├── knowledge/KnowledgePage.tsx      # 知识库页面
├── agents/AgentsPage.tsx            # 智能体页面
├── scenes/ScenesPage.tsx            # 场景页面
├── skills/SkillsPage.tsx            # 技能页面
└── env/EnvPage.tsx                  # 环境变量页面
```

## 常见修改场景

### 修改某个模块的数据结构

1. 编辑 `web/packages/core/src/schemas/studio/<模块>.ts`
2. 如果新增了 driver 或 subtype，更新对应的 union type
3. 更新页面中的 Mock 数据使其与 schema 一致

### 修改某个模块的卡片样式或详情面板

编辑 `web/apps/web/src/components/studio/<模块>/` 下的页面组件。左侧卡片通过 `ResourceCard` 渲染，右侧详情由各页面自行实现。

### 对接 skill_registry 真实 API

1. 确认 skill_registry 的路由路径
2. 更新 `web/packages/core/src/api/registry.ts` 中对应模块的路径
3. 将页面中的 Mock 数据替换为 React Query 调用

### 新增 tab 页

1. `StudioLayout.tsx` — 添加 tab 配置项
2. `web/apps/web/src/pages/StudioPage.tsx` — 添加子路由
3. 新建 `web/apps/web/src/components/studio/<模块>/` 目录和页面组件

## API 代理

能力中心（skill_registry / Blade Hub）的请求统一走 `/api/registry/*`，和其它 `/api/*` 一样由 Vite 代理到 BA 后端，再由后端带 registry token 转发。开发与生产是同一条链路；BA 后端需要配置好 Hub 地址（`BLADE_SERVICE_HUB_URL`）。
