# 需求文档

## 简介

修复四个问题：前端疯狂轮询 skill-stats (#261)、文件树事件驱动刷新、页面刷新后 plan 状态回退 (#273)、`_patchPlanWriteArguments` 未跳过失败的 Write 调用 (#280)。

## 需求

### 需求 1a - skill-stats 轮询降频 (#261)

**用户故事：** 作为开发者，我想要前端不再疯狂轮询 `/skill-stats`，以便减少服务端负载和日志噪音。

#### 验收标准

1. skill-stats 轮询间隔应该从 5 秒降至 5 分钟

### 需求 1b - 文件树事件驱动刷新

**用户故事：** 作为用户，我想要 agent 执行文件操作后文件树自动更新，以便实时看到 workspace 的变化。

#### 验收标准

1. 当 agent 执行 Write、Edit 或 run_skill_tool 工具后，服务端应该通过 Socket.IO 推送 `workspace:changed` 事件
2. 前端收到 `workspace:changed` 事件后，应该立即刷新文件树（invalidate file-tree queries）
3. FileTree 组件的兜底轮询从 5 秒降至 1 分钟

### 需求 2 - 页面刷新后 plan 状态恢复 (#273)

**用户故事：** 作为用户，我想要页面刷新后 plan 的执行进度不丢失，以便随时查看最新的 plan 状态。

#### 验收标准

1. 当用户 subscribe 一个 session 时，如果该 session 的 workspace 中存在 PLAN.yaml 文件，服务端应该读取最新内容并推送 `plan:status:update` 事件
2. 当前端收到 subscribe 后的 `plan:status:update` 事件时，应该用最新的 PLAN.yaml 内容 patch 历史消息中的 Write 工具调用参数
3. 刷新页面后，plan 步骤的状态应该与 PLAN.yaml 文件中的实际状态一致

### 需求 3 - _patchPlanWriteArguments 跳过失败的 Write 调用 (#280)

**用户故事：** 作为用户，我想要 plan 状态更新能正确 patch 到成功的 Write 调用上，以便 plan 显示不会因为失败的写入而出错。

#### 验收标准

1. 当 `_patchPlanWriteArguments` 反向搜索 Write PLAN.yaml 的工具调用时，如果该调用的 status 不是 "done"，应该跳过继续搜索
2. 当 `_patchPlanWriteArguments` 找到 status 为 "done" 的 Write 调用时，如果其 result 以 "错误" 开头，应该跳过继续搜索
3. `_patchPlanWriteArguments` 的跳过逻辑应该与 `parse-plan-messages.ts` 中的判断逻辑保持一致
