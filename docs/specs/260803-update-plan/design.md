# 技术设计

## 架构概览

新增 `builtin:update_plan` 工具，但不新增 Plan Mode、会话状态机或独立计划存储。工具调用继续使用现有 agent loop、JSONL 历史、`TurnProjection.tool_calls`、Socket.IO patch 和 REST 历史链路；前端在共享输入区展示当前会话最新清单。

```mermaid
flowchart LR
    LLM[智能体] -->|update_plan 完整快照| Tool[BuiltinToolProvider]
    Tool -->|Plan updated| Loop[agent loop]
    Loop --> History[JSONL 历史]
    Loop --> Projection[TurnProjection]
    Projection --> Stream[Socket.IO 流式]
    History --> Rest[REST 历史]
    Stream --> Card[输入框上方任务进度卡片]
    Rest --> Card
```

现有 `update_plan_status` 属于规划模式生成的 `PLAN.yaml` 执行追踪，继续独立运行。新工具只展示智能体主动维护的当前任务清单，两者不共享字段或状态。

## 后端设计

### 工具定义

- 工具名：`update_plan`
- provider：`builtin`
- 参数：
  - `explanation`：可选字符串，用于解释本次调整。
  - `plan`：必填数组，每项包含非空 `step` 和状态 `pending | in_progress | completed`。
- 校验：拒绝未知状态、空步骤、非数组计划和多个 `in_progress`。
- 结果：成功返回 `Plan updated`；不写文件、不调度任务、不保存额外服务端状态。

`planning` 模式采用工具白名单，名单不加入 `builtin:update_plan`，因此规划模式下模型看不到该工具。`executing` 模式沿用全工具集合，自动获得该工具。

### 提示词

`PromptBuilder` 仅在本轮工具列表包含 `update_plan` 时追加使用指导：复杂多步骤任务才使用、计划保持简短可验证、最多一个进行中步骤、进度变化时及时更新、简单任务不使用。这样规划模式和被显式裁剪工具的场景不会收到错误指导。

### 传输与历史

不新增协议字段。成功调用已经以 assistant `tool_calls` 和随后 tool result 写入 JSONL；`ProjectionBuilder` 会把完整参数与结果投影到 `TurnProjection.tool_calls`。Socket.IO 与 REST 因此共享同一数据模型，无需额外同步逻辑。

## 前端设计

新增任务进度专用组件，通过规范化后的 `UpdatePlan` 工具名识别调用并解析参数。任务进度由聊天壳层的 `CurrentPlanPanel` 持有，不耦合可编辑 `ChatInput`；普通聊天中它位于输入框正上方，只读分享页没有输入框时仍保留在聊天区域底部。使用专用聊天壳的业务界面在自己的输入区上方挂载同一组件。

- 卡片只展示在输入框上方，不在助手消息或技术工具详情中重复出现。
- 同一会话跨多个轮次只展示最新成功且可解析的 root 快照，忽略子智能体的局部清单。
- 失败、取消、执行中或参数损坏的最新尝试不会覆盖权威快照，而是显示独立状态提示。
- 只读会话也展示进度，不依赖输入框是否存在。
- 卡片支持折叠和展开，默认展开并持续展示完成数。
- 完成步骤显示勾选和弱化文本；进行中步骤使用强调色；待处理步骤使用中性色。
- 卡片展示 `已完成数/总数`，并在存在时展示 `explanation`。
- 流式参数未完整时显示更新中；工具失败或参数非法时显示友好的失败提示。
- `update_plan` 不计入“详情中的工具步骤数”，避免同一调用重复显示。

## 测试策略

- Python：验证工具 schema、成功结果、各类非法参数、规划模式工具过滤及动态提示词。
- TypeScript：用状态矩阵验证 root 智能体权威快照选择、失败尝试隔离、参数解析、折叠结构及状态计数。
- 投影：用同一组 assistant tool call + tool result 验证实时 builder 和 history builder 的最终 `TurnProjection` 一致。
- 回归：运行相关 Python 测试、Web 单测、Biome lint 和 TypeScript typecheck。

## 安全考虑

该工具不进行 IO、进程调用或外部请求，只校验模型输入并返回固定结果。计划文本只作为已有工具参数进入历史和 UI，沿用现有会话鉴权、转义和租户隔离边界。

## 不做什么

- 不增加或修改 Plan Mode。
- 不改动 `PLAN.yaml`、`PlanProgressTracker` 或 `update_plan_status`。
- 不增加数据库表、环境变量、版本握手或兼容层。
- 不让后端代替智能体执行或推断步骤状态。
