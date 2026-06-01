# 技术设计文档

> 与 [requirements.md](./requirements.md) 配套使用，决策编号 D-XX 沿用需求文档定义。

## 1. 架构概览

### 1.1 新旧能力并行

```text
旧能力（保留）:
  /api/solutions
  host/solutions/builtin/*
  用于当前会话入口与小 solution 运行

新能力（新增）:
  /api/prod_solution
  /api/prod_solution/dag/*
  用于 Studio 顶层业务方案建模
```

本次不改动旧 `solutions` 对外契约，避免影响现有业务。

### 1.2 Studio 页面结构

```text
/studio/prod_solution
  ├── 左侧导航: 方案 | 智能体 | 技能
  └── 右侧主面板
      ├── 方案列表页
      └── 方案 DAG 编辑页
```

建议路由：

- `/studio/prod_solution`：方案列表
- `/studio/prod_solution/:prodSolutionId`：DAG 编辑

## 2. 数据模型

## 2.1 prod_solution 主表

建议表：`prod_solution`

字段建议：

- `id` TEXT PK
- `name` TEXT NOT NULL
- `description` TEXT NULL
- `status` TEXT NOT NULL DEFAULT `draft`
- `current_dag_version` INTEGER NOT NULL DEFAULT 0
- `created_by` TEXT NOT NULL
- `created_at` TEXT NOT NULL
- `updated_at` TEXT NOT NULL

## 2.2 DAG 版本表

建议表：`prod_solution_dag`

字段建议：

- `id` INTEGER PK AUTOINCREMENT
- `prod_solution_id` TEXT NOT NULL
- `version` INTEGER NOT NULL
- `nodes_json` TEXT NOT NULL
- `edges_json` TEXT NOT NULL
- `viewport_json` TEXT NULL
- `change_message` TEXT NULL
- `change_type` TEXT NOT NULL  
  可取值：`save` | `publish` | `rollback`
- `rollback_from_version` INTEGER NULL
- `is_published` INTEGER NOT NULL DEFAULT 0
- `created_by` TEXT NOT NULL
- `created_at` TEXT NOT NULL
- UNIQUE(`prod_solution_id`, `version`)

## 2.3 预留关联（本次可占位）

- `prod_solution_biz_role`
- `prod_solution_agent_ref`

说明：本次不强制启用完整写链路，仅保证未来可平滑接入。

## 3. API 设计

## 3.1 方案元数据

- `GET /api/prod_solution`
  - 返回方案列表
- `POST /api/prod_solution`
  - 创建方案
- `GET /api/prod_solution/{id}`
  - 获取方案详情
- `PATCH /api/prod_solution/{id}`
  - 更新名称、描述、状态

## 3.2 DAG 编辑与发布

- `GET /api/prod_solution/dag/{id}`
  - 获取当前编辑版本 DAG
- `PUT /api/prod_solution/dag/{id}`
  - 保存 DAG（创建新版本）
  - 请求体包含 `base_version`，用于乐观锁
- `POST /api/prod_solution/dag/{id}/validate`
  - 返回结构化校验结果
- `POST /api/prod_solution/dag/{id}/publish`
  - 发布指定版本或当前版本

## 3.3 DAG 历史版本（一期必做）

- `GET /api/prod_solution/dag/{id}/versions`
  - 返回版本列表（`version`、`created_at`、`created_by`、`change_message`、`is_published`）
- `GET /api/prod_solution/dag/{id}/versions/{version}`
  - 返回该版本 DAG 快照（只读）
- `POST /api/prod_solution/dag/{id}/rollback`
  - 请求体：`from_version`、`message`
  - 语义：复制历史版本内容，创建一个新版本，`change_type=rollback`

## 3.4 错误码约定

- `404`：方案或版本不存在
- `409`：版本冲突（`base_version` 过期）
- `422`：DAG 结构不合法

## 4. DAG 结构与校验

建议基础结构：

```json
{
  "nodes": [
    {
      "id": "node_start",
      "type": "start",
      "title": "开始",
      "position": { "x": 80, "y": 120 },
      "config": {}
    }
  ],
  "edges": [
    {
      "id": "edge_1",
      "source": "node_start",
      "target": "node_task",
      "label": "进入",
      "condition": null
    }
  ],
  "viewport": { "x": 0, "y": 0, "zoom": 1 }
}
```

校验最小规则：

1. 必须且仅有一个开始节点
2. 至少一个结束节点
3. 连线引用节点必须存在
4. 不允许孤立节点
5. 不允许完全不可达的业务步骤

## 5. 前端交互设计

## 5.1 列表页

- 右上角“新建方案”
- 列表项支持点击进入编辑
- 空状态展示“创建第一个方案”

## 5.2 编辑页

- 顶栏：方案名称、保存状态、发布按钮、历史版本按钮
- 中央：DAG 画布
- 右侧可选：节点属性面板

## 5.3 历史版本面板

- 展示版本时间线
- 点击版本可预览只读 DAG
- 提供“回滚为新版本”按钮
- 回滚后刷新为最新版本并提示成功

## 6. 测试策略

后端：

- API 单元测试：列表/详情/保存/发布/历史/回滚
- 乐观锁冲突测试：`base_version` 不匹配返回 `409`
- 回滚语义测试：回滚后版本号递增，历史不变

前端：

- 路由测试：`/studio/prod_solution` 与 `/:id` 跳转
- 交互测试：列表进入编辑、历史版本查看、回滚按钮流程
- 一致性检查：错误态和空态文案为业务语言

## 7. 安全与审计

- 所有写接口记录 `created_by/updated_by`
- 回滚操作写入 `rollback_from_version`
- 历史版本只读接口不允许写入行为

## 8. 迁移策略

1. 新增 `prod_solution*` 表，不改旧表。
2. 新增 `/studio/prod_solution` 与 `/api/prod_solution/*`，不替换旧页面。
3. 后续分阶段接入 BizRole 与 Agent 映射。
