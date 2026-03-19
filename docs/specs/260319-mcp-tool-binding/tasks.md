# 实施计划

- [x] 1. `agent-manager.ts`：新增 `createToolBridgeExtension()` 函数
  - 定义 `DynamicToolRegistrar` 类型
  - 实现 extension factory，捕获 `pi.registerTool` 回调
  - _需求：需求 1_

- [x] 2. `agent-manager.ts`：`AgentRecord` 添加 `registerTool` 字段
  - 类型为 `DynamicToolRegistrar | undefined`
  - _需求：需求 1_

- [x] 3. `agent-manager.ts`：`#createAgentRecord()` 注入 bridge extension
  - 在 `sessionExtensions` 中加入 `createToolBridgeExtension()`
  - 用 `capturedRegistrar` 中间变量捕获回调
  - 在 `record` 创建时赋值 `registerTool: capturedRegistrar`
  - _需求：需求 1_

- [x] 4. `agent-manager.ts`：重写 `registerLoadedSkillTools()`
  - 删除对不存在的 `session.registerTool` / `session.setActiveTools` 的调用
  - 改用 `agent.registerTool(tool)` 通过 Extension API 注册
  - 删除手动 `setActiveToolsByName()` 调用（Extension API 内部自动处理）
  - _需求：需求 1_

- [x] 5. `custom-tools.ts`：`namespaceToolName()` 分隔符改为 `____`
  - `__` → `____`
  - _需求：需求 1_

- [x] 6. 构建验证
  - `pnpm build` 通过
  - _需求：需求 1_
