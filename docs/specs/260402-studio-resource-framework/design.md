# 技术设计

## 架构概览

```
web/apps/web/src/
├── App.tsx                          # 新增 /studio 路由
├── pages/
│   └── StudioPage.tsx               # Studio 入口，包含 layout + 子路由
├── components/
│   └── studio/
│       ├── StudioLayout.tsx         # 顶部 tab 导航 + 子页面容器
│       ├── ResourceListDetailLayout.tsx  # 通用左右分栏布局
│       ├── ResourceCard.tsx         # 通用资源卡片（左侧列表项）
│       ├── scenes/
│       │   └── ScenesPage.tsx       # 场景管理（卡片网格）
│       ├── skills/
│       │   └── SkillsPage.tsx       # 技能管理
│       ├── tools/
│       │   └── ToolsPage.tsx        # 工具管理
│       ├── databases/
│       │   └── DatabasesPage.tsx    # 数据库管理
│       ├── knowledge/
│       │   └── KnowledgePage.tsx    # 知识库管理
│       ├── agents/
│       │   └── AgentsPage.tsx       # 外挂智能体管理
│       └── env/
│           └── EnvPage.tsx          # 环境变量管理

web/packages/core/src/
├── schemas/
│   └── studio/
│       ├── resource-base.ts         # 基础资源 schema
│       ├── database.ts              # 数据库资源 schema
│       ├── tool.ts                  # 工具资源 schema (不与现有 tool 冲突)
│       ├── knowledge.ts             # 知识库资源 schema
│       ├── agent.ts                 # 外挂智能体 schema
│       ├── scene.ts                 # 场景 schema
│       └── env.ts                   # 环境变量 schema
├── api/
│   └── registry.ts                  # skill_registry API client
└── index.ts                         # 补充导出
```

## 技术栈

- **路由**: Wouter（与现有一致），`/studio` 下嵌套子路由
- **布局**: 自定义 CSS Grid / Flex（不用 react-resizable-panels，因为资源管理页面不需要可拖拽）
- **Schema**: Arktype（与现有一致）
- **样式**: Tailwind CSS v4（与现有一致）
- **状态**: 本次不引入新 store，各页面用 React Query 管理服务端状态
- **API**: 新建 `registry.ts` client，基于 `/api-registry` 前缀

## 路由设计

```tsx
// App.tsx 新增
<Route path="/studio/:rest*" component={StudioPage} />

// StudioPage.tsx 内部
<StudioLayout>
  <Switch>
    <Route path="/studio/scenes" component={ScenesPage} />
    <Route path="/studio/skills" component={SkillsPage} />
    <Route path="/studio/tools" component={ToolsPage} />
    <Route path="/studio/databases" component={DatabasesPage} />
    <Route path="/studio/knowledge" component={KnowledgePage} />
    <Route path="/studio/agents" component={AgentsPage} />
    <Route path="/studio/env" component={EnvPage} />
    <Route><Redirect to="/studio/scenes" /></Route>
  </Switch>
</StudioLayout>
```

## 布局设计

### StudioLayout

```
┌─ StudioHeader ──────────────────────────────────────────┐
│ [B] BladeAI Studio   [技能][工具][场景][数据库][知识库][智能体][环境变量]  [用户] │
├─────────────────────────────────────────────────────────┤
│                                                         │
│                    子页面内容                              │
│                                                         │
└─────────────────────────────────────────────────────────┘
```

- 顶部导航栏固定高度（h-14），深色背景
- 当前 tab 使用紫色（`hsl(265 70% 55%)`）高亮，与 PRD 设计稿一致
- Studio 使用独立的主色调（紫色），区分于运行态的琥珀色

### ResourceListDetailLayout（通用左右分栏）

```
┌──────────────────┬──────────────────────────────────────┐
│ [🔍 搜索...]     │                                      │
│ [+ 新建]         │          详情面板                      │
│ ┌──────────────┐ │     （由各模块自定义内容）                │
│ │ 资源卡片 1    │ │                                      │
│ │ 描述... 状态  │ │                                      │
│ ├──────────────┤ │                                      │
│ │ 资源卡片 2    │ │                                      │
│ │ 描述... 状态  │ │                                      │
│ └──────────────┘ │                                      │
└──────────────────┴──────────────────────────────────────┘
```

- 左侧固定宽度 320px，右侧自适应
- 左侧包含：搜索输入框、新建按钮、可滚动的卡片列表
- 右侧由各模块通过 children 自定义
- 组件 API：

```tsx
<ResourceListDetailLayout
  searchPlaceholder="搜索工具源..."
  onAdd={() => {}}
  items={items}
  selectedId={selectedId}
  onSelect={setSelectedId}
  renderCard={(item) => <ResourceCard ... />}
>
  {/* 右侧详情内容 */}
  <ToolDetail item={selectedItem} />
</ResourceListDetailLayout>
```

### 场景页面（特殊布局）

场景页面不用左右分栏，而是卡片网格：

```
┌─────────────────────────────────────────── [+ 新建场景] ─┐
│                                                          │
│  ┌──────────────┐ ┌──────────────┐ ┌──────────────┐     │
│  │ 日常办公场景  │ │ 联合作战场景  │ │ 客户服务场景  │     │
│  │ ● 已发布     │ │ ● 已发布     │ │ ● 草稿       │     │
│  │ • 领钞发票报销│ │ • 任务分析   │ │ • 工单处理   │     │
│  │ • KPI看板生成 │ │ • 作战代价评估│ │ • 知识问答   │     │
│  │ [编辑][复制链接]│ │ [编辑][复制链接]│ │ [编辑]      │     │
│  └──────────────┘ └──────────────┘ └──────────────┘     │
└──────────────────────────────────────────────────────────┘
```

### 环境变量页面（特殊布局）

简单的键值对表格，不用左右分栏：

```
┌────────────────────────────────────────── [+ 新增变量] ─┐
│  变量名                   值                    操作     │
│  ────────────────────────────────────────────────────   │
│  OPENAI_API_KEY           sk-***...***3f       [编辑][删除]│
│  DATABASE_HOST            192.168.1.100        [编辑][删除]│
│  DIFY_BASE_URL            https://dify.exam... [编辑][删除]│
└─────────────────────────────────────────────────────────┘
```

## Schema 设计（Arktype）

### 基础结构

```typescript
// schemas/studio/resource-base.ts
export const ResourceBase = type({
  id: "string",
  name: "string",
  description: "string",
  tags: "string[]",
})
```

### 数据库（type: "data", subtype: "db"）

```typescript
// schemas/studio/database.ts
export const MysqlConfig = type({
  host: "string",
  port: "number",
  user: "string",
  password: "string",
  database: "string",
  "charset?": "string",
  "tables?": "string[]",
  "ssl?": "boolean",
  "connection_pool_size?": "number",
  "query_timeout?": "number",
})

export const PostgresqlConfig = type({
  host: "string",
  port: "number",
  user: "string",
  password: "string",
  database: "string",
  "schema?": "string",
  "tables?": "string[]",
  "ssl_mode?": "string",
  "connection_pool_size?": "number",
  "query_timeout?": "number",
})

export const DatabaseDriver = type("'mysql' | 'postgresql'")

export const DatabaseResource = type({
  "...": ResourceBase,
  type: "'data'",
  subtype: "'db'",
  driver: DatabaseDriver,
  config: "Record<string, unknown>",  // 运行时按 driver 校验具体 config
})
```

### 工具（type: "tools"）

```typescript
// schemas/studio/tool.ts
export const McpToolConfig = type({
  "server_url?": "string",
  "command?": "string",
  "args?": "string[]",
  "env?": "Record<string, string>",
})

export const HttpToolConfig = type({
  openapi_json_path: "string",
  "base_url?": "string",
  "auth_header?": "string",
})

export const ToolDriver = type("'mcp' | 'http'")

export const ToolResource = type({
  "...": ResourceBase,
  type: "'tools'",
  subtype: ToolDriver,
  config: "Record<string, unknown>",
})
```

### 知识库（type: "knowledge"）

```typescript
// schemas/studio/knowledge.ts
export const DifyKnowledgeConfig = type({
  base_url: "string",
  api_key: "string",
  kg_name: "string",
})

export const KnowledgeDriver = type("'dify'")

export const KnowledgeResource = type({
  "...": ResourceBase,
  type: "'knowledge'",
  subtype: KnowledgeDriver,
  config: "Record<string, unknown>",
})
```

### 外挂智能体（type: "agent"）

```typescript
// schemas/studio/agent.ts
export const AgentDriver = type("'mcp' | 'http'")

export const AgentResource = type({
  "...": ResourceBase,
  type: "'agent'",
  subtype: AgentDriver,
  config: "Record<string, unknown>",
})
```

### 场景

```typescript
// schemas/studio/scene.ts
export const SceneStatus = type("'draft' | 'published'")

export const Scene = type({
  id: "string",
  name: "string",
  description: "string",
  status: SceneStatus,
  skills: "string[]",       // skill name 列表
  "created_at?": "string",
  "updated_at?": "string",
})
```

### 环境变量

```typescript
// schemas/studio/env.ts
export const EnvVariable = type({
  key: "string",
  value: "string",
  "description?": "string",
  "is_secret?": "boolean",  // 是否脱敏显示
})
```

## API Client 设计

```typescript
// api/registry.ts
const REGISTRY_PREFIX = "/api-registry"

// 通用 CRUD 工厂
function createResourceApi<T>(resourcePath: string) {
  return {
    list: () => apiFetch<T[]>(`${REGISTRY_PREFIX}${resourcePath}`),
    get: (id: string) => apiFetch<T>(`${REGISTRY_PREFIX}${resourcePath}/${id}`),
    create: (data: Partial<T>) => apiFetch<T>(`${REGISTRY_PREFIX}${resourcePath}`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
    update: (id: string, data: Partial<T>) => apiFetch<T>(`${REGISTRY_PREFIX}${resourcePath}/${id}`, {
      method: "PUT",
      body: JSON.stringify(data),
    }),
    delete: (id: string) => apiFetch<void>(`${REGISTRY_PREFIX}${resourcePath}/${id}`, {
      method: "DELETE",
    }),
  }
}

// 各模块 API（路径待 skill_registry 实际实现后确认）
export const databaseApi = createResourceApi<DatabaseResource>("/resources/databases")
export const toolApi = createResourceApi<ToolResource>("/resources/tools")
export const knowledgeApi = createResourceApi<KnowledgeResource>("/resources/knowledge")
export const agentApi = createResourceApi<AgentResource>("/resources/agents")
export const sceneApi = createResourceApi<Scene>("/resources/scenes")
export const envApi = createResourceApi<EnvVariable>("/resources/env")
```

**注意**：API 路径（如 `/resources/databases`）是占位符，待 skill_registry 实际实现 CRUD 路由后对齐。当前 Mock 阶段不会真正调用。

## Vite 代理配置

```typescript
// vite.config.ts 新增
proxy: {
  "/api": "http://localhost:8020",
  "/api-registry": {
    target: process.env.VITE_REGISTRY_URL || "http://localhost:8010",
    changeOrigin: true,
    rewrite: (path) => path.replace(/^\/api-registry/, ""),
  },
  "/socket.io": { target: "http://localhost:8020", ws: true },
}
```

## 样式方案

Studio 使用独立的紫色主色调，与运行态的琥珀色区分：

```css
/* app.css 新增 Studio 主题变量 */
.studio {
  --studio-primary: 265 70% 55%;      /* 紫色主色 */
  --studio-primary-fg: 0 0% 100%;     /* 白色前景 */
  --studio-accent: 265 30% 15%;       /* 深紫背景 */
  --studio-accent-fg: 265 60% 80%;    /* 浅紫前景 */
}
```

## Mock 数据方案

每个模块页面内置 Mock 数据常量，直接从 PRD 的 JSON 示例提取：

```typescript
// 例如 databases/mock.ts
export const MOCK_DATABASES: DatabaseResource[] = [
  {
    id: "ds_mysql_001",
    name: "订单中心MySQL",
    description: "订单中心主库，存储订单和订单明细数据",
    tags: ["order", "production"],
    type: "data",
    subtype: "db",
    driver: "mysql",
    config: { host: "192.168.1.100", port: 3306, ... },
  },
  // ... PostgreSQL mock
]
```

## 团队协作边界

| 模块 | 本次交付 | 各负责人后续补充 |
|------|---------|---------------|
| Studio 路由/导航 | ✅ 完整 | — |
| 通用布局组件 | ✅ 完整 | — |
| Arktype Schema | ✅ 完整 | 按需扩展字段 |
| API Client 骨架 | ✅ 完整 | 对齐 registry 真实路径 |
| Vite 代理 | ✅ 完整 | — |
| 数据库页面 | Mock 布局 | 连接测试、表结构浏览、查询执行 |
| 工具页面 | Mock 布局 | MCP 连接、工具发现、健康检查 |
| 知识库页面 | Mock 布局 | Dify API 对接、文档上传 |
| 智能体页面 | Mock 布局 | 智能体调用测试 |
| 环境变量页面 | Mock 布局 | 加密存储、引用检查 |
| 技能页面 | Mock 布局 | 技能编辑器、资源绑定 |
| 场景页面 | Mock 卡片 | 场景编排画布、技能拓扑图 |
| skill_registry CRUD | — | 各模块独立模型 + 路由 |

## 测试策略

- TypeScript 类型检查：`pnpm typecheck`
- Biome lint：`pnpm lint`
- 手动验证：各 tab 页可正常切换、Mock 数据正常渲染
- 不写单元测试（纯 UI 骨架，无业务逻辑）
