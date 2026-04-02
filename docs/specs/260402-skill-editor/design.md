# 技术设计：Skill 编辑器页面重构

## 架构概览

```
┌──────────────────────────────────────────────────────────────────┐
│                        SkillCreatorPage                          │
├────────┬─────────────────────────────────────┬───────────────────┤
│        │  Header: Skill名 | [文本] [可视化]   │                   │
│        ├─────────────────────────────────────┤                   │
│ Global │                                     │                   │
│Resource│   CenterPanel                       │   AI Copilot      │
│  List  │   ├─ MarkdownView (SKILL.md编辑)    │   (现有ChatPanel) │
│        │   │   └─ ResourceCards (引用资源)    │                   │
│        │   └─ FlowView (React Flow画布)      │                   │
│        ├─────────────────────────────────────┤                   │
│        │  DetailPanel (底部固定, 可拖拽高度)   │                   │
├────────┴─────────────────────────────────────┴───────────────────┘
```

## 技术栈

- **React Flow** (`@xyflow/react`): 可视化流程图画布
- **CodeMirror** 或现有编辑器组件: SKILL.md 文本编辑
- **React Query**: 数据获取和缓存
- **Zustand**: 编辑器状态管理
- **httpx**: 后端代理 HTTP 客户端

## 现有基础设施（Codex 审查后确认）

项目中已有以下相关代码，需复用而非重建：

1. **`web/packages/core/src/api/registry.ts`** — 已有 `createResourceApi` 工厂和资源 API 实例（`databaseApi`、`toolApi` 等），但路径标记为 TODO，需修正对齐 skill_registry 实际端点
2. **`web/packages/core/src/schemas/studio/`** — 已有完整的 Arktype schema 定义（`ResourceBase`、`DatabaseResource`、`ToolResource`、`KnowledgeResource`、`AgentResource`），使用 `id: string`、`tags: string[]`、`config: Record<string, unknown>`
3. **Vite 代理** — `vite.config.ts` 已配置 `/api-registry` → `VITE_REGISTRY_URL`（默认 `http://localhost:8765`），前缀重写
4. **`SKILL_REGISTRY_URL`** — `core/src/blade_agent/core/skill_registry.py` 已定义，默认 `http://localhost:8765`

## 数据流

```mermaid
sequenceDiagram
    participant FE as 前端
    participant BA as blade-agent server
    participant SR as skill_registry (8765)

    Note over FE,BA: 开发环境: Vite 代理 /api-registry → SR
    Note over FE,BA: 生产环境: 后端代理 /api/registry → SR

    FE->>BA: GET /api/registry/data-sources
    BA->>SR: GET /data-sources
    SR-->>BA: [DataSource...]
    BA-->>FE: [DataSource...] (secrets_json 已脱敏)

    FE->>BA: GET /api/sessions/{id}/skill-info
    BA-->>FE: {resources: [...], skill_md: "..."}
```

## 后端设计

### 代理路由 (`server/src/blade_agent/server/routes/registry.py`)

新增 `registry` 路由模块，代理 skill_registry 的资源接口。

**复用现有 `SKILL_REGISTRY_URL` 环境变量**（默认 `http://localhost:8765`），不新增配置字段。

```python
# 路由前缀: /api/registry
# 所有接口绑定 get_current_user_id 鉴权依赖

# 透传代理的接口:
GET /api/registry/tools/providers          → GET {SKILL_REGISTRY_URL}/tools/providers
GET /api/registry/tools/providers/{id}     → GET {SKILL_REGISTRY_URL}/tools/providers/{id}
GET /api/registry/data-sources             → GET {SKILL_REGISTRY_URL}/data-sources
GET /api/registry/data-sources/{id}        → GET {SKILL_REGISTRY_URL}/data-sources/{id}
GET /api/registry/knowledge-bases          → GET {SKILL_REGISTRY_URL}/knowledge-bases
GET /api/registry/knowledge-bases/{id}     → GET {SKILL_REGISTRY_URL}/knowledge-bases/{id}
GET /api/registry/agents                   → GET {SKILL_REGISTRY_URL}/agents
GET /api/registry/agents/{id}              → GET {SKILL_REGISTRY_URL}/agents/{id}
```

**实现要点：**
- 使用 `httpx.AsyncClient` 做请求转发，设置 10s 超时
- 透传 skill_registry 响应的 JSON 和状态码
- 对 upstream non-2xx 响应，转换为标准 HTTPException
- `secrets_json` 字段脱敏（替换为 `"***"`）
- 使用 `get_current_user_id` 鉴权依赖

### 前端 API 路径修正

修正现有 `registry.ts` 中 TODO 标记的路径，对齐 skill_registry 实际端点：

```
/resources/databases  → /data-sources      (对齐 skill_registry)
/resources/tools      → /tools/providers   (对齐 skill_registry)
/resources/knowledge  → /knowledge-bases   (对齐 skill_registry)
/resources/agents     → /agents            (对齐 skill_registry)
/resources/scenes     → /scenarios         (对齐 skill_registry)
```

同时更新 `REGISTRY_PREFIX`：
- 开发环境保持 `/api-registry`（走 Vite 代理）
- 生产环境切换为 `/api/registry`（走后端代理）

### 前端 Schema 适配

现有 `schemas/studio/` 使用 `id: string`、`tags: string[]`、`config: Record<string, unknown>`，但 skill_registry 返回 `id: number`、`tags: string`（逗号分隔）、`config_json: string`（JSON 字符串）。

**解决方案**：在 `registry.ts` API 层做响应转换，将 skill_registry 原始格式映射为现有 schema 格式：
```typescript
// API 响应转换层
function normalizeResource(raw: RawResource): ResourceBase {
  return {
    id: String(raw.id),
    name: raw.name,
    description: raw.description,
    tags: raw.tags ? raw.tags.split(",").map(t => t.trim()) : [],
    config: raw.config_json ? JSON.parse(raw.config_json) : {},
    // ...其他字段直接透传
  }
}
```

这样下游组件可以统一使用现有的 `ResourceBase`、`ToolResource` 等类型，不需要感知 skill_registry 的原始格式。

## 前端设计

### 组件结构

```
SkillCreatorPage (改造)
├── SkillEditorHeader          # 新: Skill名称 + 视图切换按钮
├── ResizablePanelGroup (水平)
│   ├── GlobalResourcePanel    # 新: 替代现有 SkillCreatorLeftPanel
│   │   ├── SearchInput
│   │   └── ResourceCategoryList
│   │       ├── ToolProviders  (工具)
│   │       ├── DataSources    (数据源)
│   │       ├── KnowledgeBases (知识库)
│   │       └── Agents         (智能体)
│   ├── CenterPanel
│   │   ├── ViewTabs           # [文本编辑] [可视化]
│   │   ├── MarkdownView       # tab: SKILL.md 编辑 + 资源卡片
│   │   │   ├── Editor
│   │   │   └── ResourceCards
│   │   ├── FlowView           # tab: React Flow 画布
│   │   │   └── ReactFlow
│   │   │       ├── SkillNode (自定义节点)
│   │   │       ├── ResourceNode (自定义节点)
│   │   │       └── Edges
│   │   └── DetailPanel        # 底部固定面板
│   │       ├── DragHandle
│   │       ├── PanelHeader (资源名 + 关闭按钮)
│   │       └── ResourceDetail (配置详情)
│   └── CopilotPanel           # 现有 AI 聊天面板
```

### 状态管理

复用 `skill-creator-store.ts`，扩展以下状态：

```typescript
interface SkillEditorState {
  // 现有
  skillInfo: { name: string; description: string } | null

  // 新增
  activeView: "markdown" | "flow"     // 当前视图模式
  selectedResource: ResourceBase | null // 当前选中的资源（用于底部面板）
  detailPanelOpen: boolean             // 底部面板是否展开
  detailPanelHeight: number            // 底部面板高度
}
```

### React Flow 自定义节点

- **SkillNode**: 技能的主流程节点（执行步骤），渲染步骤名称和图标
- **ResourceNode**: 外挂资源节点（数据源、工具、知识库、智能体），用不同颜色/图标区分类型
- **Edge**: 连接流程节点与资源节点的边

### 底部详情面板交互

1. 点击资源卡片/节点 → `setSelectedResource(resource)` → 面板滑出
2. 面板顶部有拖拽手柄，支持调整高度
3. 点击关闭按钮 → `setSelectedResource(null)` → 面板收起
4. 面板内容根据资源类型渲染不同的配置详情
5. 切换选中资源时面板内容更新

## 测试策略

- 后端代理路由：pytest 测试请求转发逻辑（mock httpx）
- 前端：验证视图切换、资源选中、面板展开/收起的交互
- 集成：验证前端 → blade-agent → skill_registry 的完整数据流

## 安全考虑

- 后端代理绑定 `get_current_user_id` 鉴权依赖，与现有路由一致
- `secrets_json` 字段在代理层脱敏，不暴露给前端
- 代理请求设置 10s 超时，upstream 异常转为标准 HTTPException
- 校验路径参数，防止路径遍历
