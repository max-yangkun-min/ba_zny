# 需求文档

## 简介

pi-prototype 中 `pi-shim.ts` 和 `shims.d.ts` 的类型定义与上游 `@mariozechner/pi-coding-agent@0.59.0` 的实际 API 不一致，导致运行时崩溃。最典型的症状是 `ctx.sessionManager.getEntries()` 在 `session_start` 事件回调中因 `ctx.sessionManager` 为 `undefined` 而报错。

根本原因是我们的 shim 层是基于旧版 API 手写的，没有跟随上游更新。

## 需求

### 需求 1 - 修复 pi-shim.ts 类型定义

**用户故事：** 作为开发者，我希望 pi-shim.ts 的类型定义与上游包的实际 API 一致，以便在编译期捕获类型错误而非运行时崩溃。

#### 验收标准

1. `PiExtensionContext` 接口应与上游 `ExtensionContext` 对齐，包括 `sessionManager: ReadonlySessionManager` 等所有必要属性
2. `PiExtensionCommandContext` 应扩展 `PiExtensionContext` 并包含 `newSession`、`fork` 等命令专用方法
3. `SessionManager.inMemory()` 的返回类型应为正确的 `SessionManager` 类型，而非 `unknown`
4. `CustomTool.execute()` 的签名应包含 `ctx: ExtensionContext` 作为第5个参数
5. 所有使用 `ctx.sessionManager` 的代码在更新类型后仍能正常编译和运行

### 需求 2 - 修复 shims.d.ts 类型声明

**用户故事：** 作为开发者，我希望 `shims.d.ts` 中对 `@mariozechner/pi-coding-agent` 模块的声明与实际导出一致。

#### 验收标准

1. `shims.d.ts` 中的 `ToolDefinition.execute` 签名应与上游 `CustomTool.execute` 一致
2. `SessionManager` 声明应包含完整的方法集
3. `ExtensionApi` 应正确声明 `registerTool`、`registerCommand`、`appendEntry`、`sendMessage` 等方法的类型
4. 所有现有代码使用 shims.d.ts 中声明的类型时不会出现类型错误

### 需求 3 - 消除所有 sessionManager 运行时崩溃

**用户故事：** 作为用户，我希望 `write_plan` 工具不再崩溃，所有使用 `sessionManager` 的地方都能正常工作。

#### 验收标准

1. `plan-mode.ts` 中 `session_start` 回调里 `ctx.sessionManager.getEntries()` 正常工作
2. `index.ts` 中 `extractLastUserMessage()` 正常工作
3. TypeScript 编译通过，无类型错误
4. `pnpm build` 成功
