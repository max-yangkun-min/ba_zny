# 技术设计

## 架构概览

本修复涉及 pi-prototype 的类型系统层，不改变运行时逻辑。核心思路是**直接使用上游包导出的类型**，而非手写近似类型。

## 修改策略

### 方案：直接导入上游类型 + 最小化 shim

上游 `@mariozechner/pi-coding-agent@0.59.0` 在 `dist/core/extensions/types.d.ts` 中导出了完整的扩展系统类型。我们的策略是：

1. **删除 `shims.d.ts` 中对 `@mariozechner/pi-coding-agent` 的手写声明** — 上游包已有 `.d.ts` 文件，不需要 ambient module 声明
2. **重写 `pi-shim.ts`** — 从上游包直接 re-export 类型，而非手写接口
3. **更新使用方** — `plan-mode.ts`、`index.ts` 等文件适配新类型

### 具体变更

#### 1. `shims.d.ts`

- 删除 `declare module "@mariozechner/pi-coding-agent"` 整个块
- 保留 `@modelcontextprotocol/sdk` 和 `yaml` 的声明（如果上游没有类型）

#### 2. `pi-shim.ts`

从上游包直接 re-export 需要的类型和值：

```typescript
// 值导出（运行时需要）
export { createAgentSession, createCodingTools, SessionManager } from "@mariozechner/pi-coding-agent"

// 类型导出
export type { ExtensionContext, ExtensionCommandContext, CustomTool } from "@mariozechner/pi-coding-agent/hooks"
// 或从主入口导出，取决于上游导出结构
```

保留必要的 shim 封装（如 `DefaultResourceLoader`、`InteractiveMode` 等未被上游类型覆盖的部分）。

#### 3. `plan-mode.ts`

- 导入类型从 `pi-shim.ts` 的新 re-export
- `session_start` 回调中 `ctx.sessionManager.getEntries()` — 如果上游类型正确，不需要改代码
- 如果 `SessionEntry` 类型结构不同，适配 filter 逻辑

#### 4. `index.ts`

- `extractLastUserMessage()` 中 `ctx.sessionManager.getEntries()` — 适配新的 `SessionEntry` 类型
- 类型断言 `as Record<string, unknown>` 可以去掉，使用上游的具体类型

#### 5. `agent-manager.ts`

- `SessionManager.inMemory()` 返回类型将自动正确
- `session` 对象类型将匹配上游 `AgentSession`

#### 6. `custom-tools.ts`

- 工具的 `execute` 签名需匹配上游 `CustomTool` 接口

## 需要修改的文件清单

1. `pi-prototype/src/shims.d.ts` — 删除 `@mariozechner/pi-coding-agent` 声明
2. `pi-prototype/src/pi-shim.ts` — 重写为 re-export + 最小 shim
3. `pi-prototype/src/plan-mode.ts` — 适配新类型
4. `pi-prototype/src/index.ts` — 适配新类型
5. `pi-prototype/src/agent-manager.ts` — 适配新类型
6. `pi-prototype/src/custom-tools.ts` — 适配工具签名
7. `pi-prototype/src/helicone.ts` — 如有类型引用需适配
8. `pi-prototype/src/memory.ts` — 如有类型引用需适配

## 测试策略

- `pnpm build` 编译通过即为主要验证
- 不需要新增单元测试，这是纯类型修复

## Codex 验证结果

1. **PASS**: `@mariozechner/pi-tui`、`@mariozechner/pi-agent-core`、`@mariozechner/pi-ai` 已作为传递依赖安装，删除 shims.d.ts 声明后不会导致编译失败
2. **PASS**: 运行时导出 (`DefaultResourceLoader`, `InteractiveMode` 等) 均存在且类型正确
3. **PASS**: 上游 `CustomEntry` 结构与 plan-mode.ts 的 filter 逻辑兼容
4. **FAIL**: `@mariozechner/pi-coding-agent/hooks` 子路径不存在 — 所有类型应从主入口导入
5. **FAIL**: 上游没有 `CustomTool` 导出，对应类型名为 `ToolDefinition`
6. **FAIL**: 上游没有导出 `ToolContext` 和 `ToolExecutionResult` — 需要从上游找到对应导出名
7. **FAIL**: 上游 `execute` 签名中 `signal: AbortSignal | undefined`，需要适配

### 修正后的导入策略

```typescript
// 从主入口导入所有类型
import type {
  ExtensionContext,
  ExtensionCommandContext,
  ExtensionAPI,
  ExtensionFactory,
  ToolDefinition,
  SessionEntry,
  CustomEntry,
} from "@mariozechner/pi-coding-agent"

// ToolContext 和 ToolExecutionResult 需要查找上游对应名称
// 上游使用 AgentToolResult 代替 ToolExecutionResult
// ToolContext 对应 ExtensionContext（工具的第5个参数就是 ExtensionContext）
```

## 风险

- 低风险：纯类型层面修改，运行时行为不变
