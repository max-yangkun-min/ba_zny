# 技术设计

## 架构概览

本次改造把 `prod_solution` 从“只有流程 DAG 的方案”扩展为“同时包含流程和架构的拓扑”。流程和架构在业务上属于同一个拓扑，但在数据、版本、AI 会话和编辑状态上独立。

```mermaid
flowchart LR
  A[prod_solution] --> B[流程 DAG]
  A --> C[架构 Architecture]
  B --> B1[flow_session_id]
  C --> C1[architecture_session_id]
  B --> B2[prod_solution_dag versions]
  C --> C2[prod_solution_architecture versions]
  UI[拓扑编辑页] --> B
  UI --> C
```

## 数据模型

### prod_solution 表

新增字段：

- `flow_session_id TEXT`
- `flow_ai_assist INTEGER NOT NULL DEFAULT 0`
- `architecture_session_id TEXT`
- `architecture_ai_assist INTEGER NOT NULL DEFAULT 0`
- `current_architecture_version INTEGER NOT NULL DEFAULT 0`

兼容策略：

- 现有 `session_id` 视为旧流程会话字段。
- 迁移时如果 `flow_session_id` 为空，读取时用 `session_id` 作为流程会话 fallback。
- 现有 `ai_assist` 视为旧流程 AI 字段。
- 迁移时如果 `flow_ai_assist` 未设置，读取时用 `ai_assist` 作为 fallback。
- 新写入统一写 `flow_session_id` / `flow_ai_assist` / `architecture_session_id` / `architecture_ai_assist`。

### prod_solution_architecture 表

新增版本表：

```sql
CREATE TABLE IF NOT EXISTS prod_solution_architecture (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  prod_solution_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  nodes_json TEXT NOT NULL,
  edges_json TEXT NOT NULL,
  viewport_json TEXT,
  change_message TEXT,
  change_type TEXT NOT NULL,
  rollback_from_version INTEGER,
  is_published INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(prod_solution_id, version)
);
```

新增索引：

```sql
CREATE INDEX IF NOT EXISTS idx_prod_solution_architecture_solution_version
ON prod_solution_architecture(prod_solution_id, version DESC);
```

## 架构数据结构

```ts
type ArchitecturePayload = {
  nodes: ArchitectureNode[]
  viewport?: Record<string, unknown> | null
}

type ArchitectureNode = {
  id: string
  name: string
  parent_id?: string | null
  dashed_parent_ids?: string[]
  title?: string
  description?: string
}
```

默认架构：

```json
{
  "nodes": [
    { "id": "root", "name": "组织", "parent_id": null, "dashed_parent_ids": [] }
  ],
  "viewport": { "x": 0, "y": 0, "zoom": 1 }
}
```

## 校验规则

### 基础校验

- 节点 `id` 必须非空且唯一。
- `parent_id` 如果存在，必须引用存在的节点。
- `dashed_parent_ids` 如果存在，必须是数组，且每一项必须引用存在的节点。
- 节点不能把自己设为 `parent_id` 或 `dashed_parent_ids`。

### 主树约束

只对 `parent_id` 表示的主汇报关系生效：

- 每个节点最多只有一个主上级，因为字段结构本身只允许一个 `parent_id`。
- `parent_id` 关系不能形成环。
- 第一版强制单根：只有一个节点的 `parent_id` 为空。

### 虚线关系

`dashed_parent_ids` 表示的关系不参与主树约束：

- 允许跨层级。
- 允许多条。
- 允许形成辅助关系网络。

## API 设计

沿用 DAG API 风格，新增 architecture 路由：

- `GET /api/prod_solution/architecture/{prod_solution_id}`
- `PUT /api/prod_solution/architecture/{prod_solution_id}`
- `POST /api/prod_solution/architecture/{prod_solution_id}/validate`
- `POST /api/prod_solution/architecture/{prod_solution_id}/publish`
- `GET /api/prod_solution/architecture/{prod_solution_id}/versions`
- `GET /api/prod_solution/architecture/{prod_solution_id}/versions/{version}`
- `POST /api/prod_solution/architecture/{prod_solution_id}/rollback`
- `DELETE /api/prod_solution/architecture/{prod_solution_id}/versions/{version}`

请求和响应结构与 DAG 对齐：

```ts
type ArchitectureVersion = {
  solution_id: string
  version: number
  nodes: ArchitectureNode[]
  viewport?: Record<string, unknown> | null
  created_at: string
  created_by: string
  message?: string | null
  change_type: string
  rollback_from_version?: number | null
  is_published: boolean
}
```

## 新建拓扑流程

前端创建拓扑时：

1. 始终创建流程会话 `flow_session_id`。
2. 始终创建架构会话 `architecture_session_id`。
3. 上传用户附件时，第一版同时上传到两个会话，避免 AI 生成流程或架构时缺资料。
4. 调用 `createProdSolution` 时传：
   - `flow_session_id`
   - `flow_ai_assist`
   - `architecture_session_id`
   - `architecture_ai_assist`

后端创建拓扑时：

1. 写入 `prod_solution`。
2. 初始化 `prod_solution_dag`。
3. 初始化 `prod_solution_architecture`，默认一个根节点。
4. 设置 `current_dag_version = 1`。
5. 设置 `current_architecture_version = 1`。

## AI 辅助

流程 AI：

- 使用 `flow_session_id`。
- 写入 `dag-spec.md`。
- 初始提示要求生成 `/workspace/dag.json`。
- 监听 `dag.json` 并同步流程草稿。

架构 AI：

- 使用 `architecture_session_id`。
- 写入 `architecture-spec.md`。
- 初始提示要求生成 `/workspace/architecture.json`。
- 监听 `architecture.json` 并同步架构草稿。

两个会话互不复用，避免上下文、文件、初始提示互相干扰。

## 前端设计

### 页面结构

`ProdSolutionPage` 保留同一个拓扑详情页：

- 顶部页签：`流程` / `架构`
- 流程页签：现有 DAG 编辑能力
- 架构页签：新增 Architecture 编辑能力

### 操作按钮下沉到图区域

从页面标题栏移除以下按钮：

- 图形/文本
- 历史
- 发布
- 校验

在每个编辑区域内部放置自己的工具条：

- 流程工具条：控制流程模式、流程历史、流程发布、流程校验。
- 架构工具条：控制架构模式、架构历史、架构发布、架构校验。

### 架构图形编辑器

第一版不支持拖拽连边。通过节点操作创建关系：

- 节点卡片或节点菜单提供“新增下属”。
  - 创建新节点。
  - 新节点的 `parent_id` 指向当前节点。
- 节点菜单提供“设置虚线汇报/协作关系”。
  - 从现有节点选择其他汇报上级。
  - 将该上级追加到当前节点的 `dashed_parent_ids`。
- 节点菜单提供“更改主上级”。
  - 替换该节点已有 `parent_id`。
  - 执行主树约束校验。

图形展示：

- 实线关系使用普通连线。
- 虚线关系使用 dashed 样式。
- 布局以 `parent_id` 主树为主，`dashed_parent_ids` 作为 overlay。

### 文本编辑

架构文本编辑使用完整 JSON：

```json
{
  "nodes": [],
  "viewport": { "x": 0, "y": 0, "zoom": 1 }
}
```

应用文本到图形时先执行结构校验和主树约束校验。

## 测试策略

### 后端测试

- 创建拓扑时同时初始化 DAG 和架构。
- 旧数据没有架构时可以读取默认根节点。
- 架构保存、发布、历史、版本读取、回滚。
- 架构校验：
  - 节点 ID 重复失败。
  - 边引用不存在节点失败。
  - 实线多父失败。
  - 实线成环失败。
  - 虚线多关系成功。

### 前端测试

- 新建拓扑弹窗显示两个 AI 辅助选项。
- 勾选流程 AI 和架构 AI 时分别创建两个会话。
- 流程页签和架构页签工具条互不影响。
- 架构文本编辑可以同步到图形草稿。
- 架构图形操作可以新增下属和虚线关系。

## 安全考虑

- 后端所有保存、发布、回滚接口继续使用当前认证用户。
- 架构 JSON 只作为结构化数据保存，不执行用户输入。
- 前端展示节点名称、描述时按 React 默认转义处理。
- AI 生成的 `architecture.json` 必须经过校验后才同步到草稿或发布。
