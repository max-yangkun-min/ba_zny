# 实施计划

- [ ] 1. 创建 `skill-runner.py`
  - 位于 `pi-prototype/src/skill-runner.py`
  - 实现 `--list`：importlib 导入 tools.py，发现 `@tool` 装饰的 StructuredTool，输出 JSON 列表
  - 实现 `--detail`：输出单个工具的 name、description、args_schema（过滤 InjectedToolArg）
  - 实现 `--run`：执行工具，自动注入 session_dir，输出 JSON 结果
  - 错误处理：tools.py 不存在、工具名不存在、执行异常
  - _需求：1_

- [ ] 2. 删除 MCP 相关代码
  - 删除 `src/mcp-client.ts` 整个文件
  - 删除 `src/__tests__/mcp-tool-binding.test.ts`
  - 删除 `src/__tests__/child-agent-mcp-preload.test.ts`
  - `types.ts`：删除 `McpToolInfo`、`McpClientPoolOptions`，从 `CustomToolDeps` 删除 `mcpClientPool`
  - `package.json`：删除 `@modelcontextprotocol/sdk` 和 `@sinclair/typebox` 依赖
  - _需求：3_

- [ ] 3. 重写 `custom-tools.ts` 工具集
  - 删除 `load_skill`、`mcpToolToDefinition`、`namespaceToolName`、`jsonSchemaToTypeBox` 等 MCP 函数
  - 新增 `resolveSkillPath()` 辅助函数
  - 新增 `runSkillRunner()` subprocess 调用封装
  - 新增 `list_skill_tools`、`get_skill_tool_detail`、`run_skill_tool` 三个 built-in 工具
  - _需求：2_

- [ ] 4. 简化 `agent-manager.ts`
  - 删除 `McpClientPool` 实例化和 `dispose()` 中的 `closeAll()`
  - 删除 `#preloadSkillTools()` 方法
  - 删除 `registerLoadedSkillTools()` 和相关动态注册逻辑
  - 修改 `createChildPromptExtension()`：改为注入工具列表 + 引导使用 list/detail/run
  - 从 custom tools deps 中移除 `mcpClientPool`，添加 `sessionDir`
  - _需求：3, 4_

- [ ] 5. 简化 `index.ts` 入口
  - 移除 MCP 相关的导入和初始化
  - 确认无残留引用
  - _需求：3_

- [ ] 6. 编译验证 + lint
  - `pnpm build` 通过
  - 无 TypeScript 错误
  - _需求：3（验收标准 8）_
