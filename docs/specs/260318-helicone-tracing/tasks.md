# 实施计划

- [ ] 1. 创建 `helicone.ts` 模块
  - 实现 `createHeliconeExtension(model, sessionId, agentId, interactPrefix)` 工厂函数
  - 通过 `context` / `turn_start` / `turn_end` 事件追踪 turn 计数
  - 在事件处理器中更新 `model.headers` 的 `Helicone-Session-Path`
  - 实现 `configureHeliconeModel(model, heliconeApiKey, sessionId)` 用于初始化 model 对象
  - 实现 `buildSessionPath(interactPrefix, agentId, turnIndex)` 路径构建函数
  - _需求：需求 2, 需求 3_

- [ ] 2. 修改 `agent-manager.ts` 集成 Helicone
  - 移除所有 Langfuse 导入和调用
  - 在构造函数中 clone model 对象并配置 Helicone headers
  - 在 `#createAgentRecord` 中为每个 agent 创建 Helicone extension
  - 维护 interact 计数器和 label
  - _需求：需求 1, 需求 2, 需求 3_

- [ ] 3. 清理 Langfuse 相关代码
  - 删除 `langfuse.ts`
  - 从 `package.json` 移除 `langfuse` 依赖
  - 更新 `types.ts`：`langfuseTraceId` → `heliconeSessionId`
  - 更新 `index.ts` 中的 model 加载逻辑
  - 更新 `.env` 和 `.env.example`
  - _需求：需求 1_

- [ ] 4. 端到端验证
  - TypeScript 编译零错误
  - 用 Claude Haiku 发送简单 prompt，验证 Helicone 控制台 session tree
  - 验证降级场景（无 HELICONE_API_KEY 时正常运行）
  - _需求：需求 2, 需求 3_
