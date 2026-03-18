# 实施计划

- [ ] 1. 删除 `shims.d.ts` 中 `@mariozechner/pi-coding-agent` 的手写声明
  - 只删除 `declare module "@mariozechner/pi-coding-agent"` 块
  - 保留 `@modelcontextprotocol/sdk` 和 `yaml` 的声明
  - _需求：需求 2_

- [ ] 2. 重写 `pi-shim.ts`，从上游包 re-export 类型
  - 值导出: `createAgentSession`, `createCodingTools`, `SessionManager` 从主入口直接 re-export
  - 类型导出: `ExtensionContext`, `ExtensionCommandContext`, `ExtensionAPI`, `ExtensionFactory`, `ToolDefinition`, `SessionEntry`, `CustomEntry`, `AgentToolResult`, `AgentToolUpdateCallback` 从主入口 re-export
  - 保留 `DefaultResourceLoader`, `InteractiveMode`, `runPrintMode`, `initTheme` 的运行时 shim（使用 `as unknown as` 封装）
  - 保留 `getModel` 从 `@mariozechner/pi-ai` 的 shim
  - 删除手写的 `PiSession`, `PiExtensionUi`, `PiExtensionContext`, `PiExtensionCommandContext`, `PiExtensionApi`, `PiExtensionFactory`, `PiToolDefinition`, `PiModel` 接口
  - _需求：需求 1, 需求 2_

- [ ] 3. 更新 `custom-tools.ts` 适配新类型
  - 将 `ToolContext` 替换为 `ExtensionContext`（上游工具的第5个参数就是 ExtensionContext）
  - 将 `ToolExecutionResult` 替换为 `AgentToolResult`
  - 适配 `execute` 签名: `signal: AbortSignal | undefined`
  - _需求：需求 1_

- [ ] 4. 更新 `plan-mode.ts` 适配新类型
  - 将 `PiExtensionContext` 替换为 `ExtensionContext`
  - 将 `PiExtensionFactory` 替换为 `ExtensionFactory`
  - 适配 `CustomEntry` 类型的 filter 逻辑
  - _需求：需求 3_

- [ ] 5. 更新 `index.ts` 适配新类型
  - 将 `PiExtensionApi`, `PiExtensionContext`, `PiExtensionFactory` 替换为上游类型
  - 适配 `extractLastUserMessage` 中 `SessionEntry` 类型
  - _需求：需求 3_

- [ ] 6. 更新 `agent-manager.ts` 适配新类型
  - 将 `PiExtensionFactory`, `PiModel`, `PiSession`, `PiToolDefinition` 替换为上游类型
  - _需求：需求 1_

- [ ] 7. 更新 `helicone.ts` 和 `memory.ts` 适配新类型
  - 将 `PiExtensionFactory`, `PiModel` 替换为上游类型
  - _需求：需求 1_

- [ ] 8. 编译验证
  - 运行 `pnpm build` 确保编译通过
  - _需求：需求 1, 需求 2, 需求 3_
