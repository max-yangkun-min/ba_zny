# 实施计划

- [x] 1. 导出 `mcpToolToDefinition` 和 `namespaceToolName`
  - 修改 `custom-tools.ts`，导出已有的包装函数供 `agent-manager.ts` 使用
  - _需求：需求 1_

- [x] 2. 实现 `#preloadSkillTools` 方法
  - 在 `agent-manager.ts` 中新增私有方法，连接 MCP 端点并预注册工具
  - 10 秒超时，try-catch 降级
  - _需求：需求 1_

- [x] 3. 实现 `createChildPromptExtension`
  - 合并 prompt 清理和技能上下文注入为一个 extension
  - `stripProjectContext` 移除 `# Project Context`
  - `sanitizePromptValue` 防止 prompt injection
  - 基于 `PreloadState` 动态生成工具提示
  - _需求：需求 1, 需求 2_

- [x] 4. 修改 `createChildAgent` 流程
  - 创建 `PreloadState` 共享状态
  - `#createAgentRecord` 时传入 `createChildPromptExtension`
  - `#preloadSkillTools` 填充 `preloadState.toolNames`
  - _需求：需求 1_

- [x] 5. 简化 `formatChildUserMessage`
  - 移除 `<system-reminder>` 注入，只返回任务文本
  - _需求：需求 2_

- [x] 6. 编写单元测试（19 个全部通过）
  - MCP 工具预注册：成功注册、hasMcpTools=false 兜底探测、端点不可用静默降级、空工具跳过、注册失败降级
  - stripProjectContext：保留 Current date 尾部、无 Project Context 不影响、末尾无 Current date、保留前置内容、AGENTS.md 多级标题
  - 技能上下文注入：预加载成功列出工具名、失败提示手动加载、markdown 标题转义、XML 标签转义、合法 # 保留、控制字符转义
  - formatChildUserMessage：只返回任务文本
  - _需求：需求 1, 需求 2_

- [ ] 7. 集成测试
  - 通过 TUI 交互式测试验证子智能体实际获得 MCP 工具
  - 使用 `default/战场态势获取`（hasMcpTools=true）作为测试技能
  - _需求：需求 1_
