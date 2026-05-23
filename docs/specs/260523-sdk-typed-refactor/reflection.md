# 独立反思报告

## 结论

整体评分：**中**。

核心方向是对的：`client` / `react` 边界基本成立，类型来源回到后端 schema，apps/web 已经通过 SDK dogfooding。但当前实现仍有明显过渡痕迹：React 子包还保留较多兼容 facade，`event-bridge` 仍在消化 legacy payload，部分 resource 类偏厚。已直接修掉本期最值得收敛的 3 个问题。

## 已修复的可简化项

1. `4272040c`：修复后端地址切换后 socket 桥接失效。
   - 问题：`BladeClient.setBaseUrl()` 会销毁旧 socket，但 apps/web 不会重新执行 `attachClientToStores()`，导致全局 `getSocket()` 仍指向旧 `AgentSocket`。
   - 修复：`main.tsx` 收敛为 `applyBackendUrl()`，切换 baseUrl 时同步重建 store 注入和 socket event bridge。

2. `65628650`：移除 `@blade-hq/agent-kit` root export。
   - 问题：requirements/design 均要求明确使用 `/client` 与 `/react`，root export 指回 React 会重新制造模糊入口。
   - 修复：从 `exports` 和 `publishConfig.exports` 删除 `"."`。

3. `7e5dcc01`：移除旧式隐式客户端初始化。
   - 问题：`AgentKitProvider` 使用 `useEffect` 延迟配置 client/socket，与同步 bootstrap 决策冲突；`getClient()` 在未 bootstrap 时隐式创建 `window.location.origin` client，会掩盖初始化错误。
   - 修复：删除 `AgentKitProvider`、`configureClient`、`setBaseUrl`、`initSocket`、`setSocketBaseUrl`；`getClient()` 只读取 `getBootstrappedClient()`。

## D-01 至 D-11 scope 核对

- D-01：需要本期实现。单包与 `/client`、`/react` 是本次重构的边界基础；root export 已移除。
- D-02：需要本期实现。`client` 不能依赖 React/Zustand，否则第三方 Vue/Node 场景不成立。
- D-03：需要本期实现。REST 类型生成是消除手写 schema 漂移的关键收益。
- D-04：需要本期实现，但只应覆盖事件清单和核心 schema。非核心 payload 保持 `unknown` 是正确降 scope。
- D-05：需要本期实现。占位事件必须进入事件表，否则 TypedSocket 会让现有事件路径编译失败。
- D-06：需要本期实现。当前直接复用 Socket.IO 泛型，没有额外 runtime wrapper，抽象厚度可接受。
- D-07：需要本期实现。cookie + Bearer fallback 是 SDK 可用性的基本能力。
- D-08：需要本期实现，但“全部资源方法化”不应继续扩大。当前仍保留 `apiFetch` 兼容面，属于迁移成本控制。
- D-09：需要本期实现。生成类型纳入 CI 是强类型重构的守护条件。
- D-10：需要本期实现。无需发布流程，但 package surface 必须收敛；root export 已修正。
- D-11：需要本期实现。Zustand stores 放在 `react` 是清晰边界；非 React 用户只消费 `client`。

## 主动不改的项

- 不拆 `react/sockets/event-bridge.ts`。
  - 理由：notes-task3 中的 legacy payload 适配仍成立；生成类型和旧 store 形态还没完全对齐。现在强拆会把风险推到聊天流式主路径。

- 不把所有 resource 类纯函数化。
  - 理由：`sessions`、`software-factory`、`vibe-coding` 偏厚，但厚度主要来自真实端点数量、FormData/blob/text 等响应形态，而不是无意义封装。纯函数化不会减少复杂度，只会散掉共享认证和 URL 构造。

- 不删除 `react/api/*` facade 与 `apiFetch`。
  - 理由：apps/web 仍有大量内部调用依赖这些薄 facade；本期目标是 SDK dogfooding 和边界收敛，不是一次性改完所有业务调用形态。已删除会制造隐式 client 的旧入口。

- 不处理 `webdav-config.ts` 的 `fetch`。
  - 理由：它读取前端 WebDAV 配置，不属于后端 SDK API；现有 `SDK-EXEMPT` 合理。

- 不新增 `_internal`。
  - 理由：当前代码里没有 `_internal` 目录；继续保持没有内部共享层，避免过早抽象。

## 一致性观察

- 命名：resource 文件基本使用 kebab-case，类名使用 `XxxResource`，保持一致；删除 `AgentKitProvider` 后也减少了一个与 `BladeClientProvider` 并存的 Provider 命名分叉。
- 错误处理：HTTP 失败统一走 `BladeApiError`；`getBootstrappedClient()` / `getSocket()` 使用 `Error` 表达编程时序错误；store 内 `return null` 只用于空状态查询。当前风格可以接受。
- 子包边界：`client` 没有 React/Zustand 依赖；React 侧通过 bootstrap 注入 client。边界清晰度比原实现更好，但 React 子包 facade 仍偏多。

## 验证

- `cd web && pnpm -F @blade-hq/agent-kit typecheck`：通过
- `cd web && pnpm -F @blade-hq/agent-kit test`：通过，14 个测试文件、68 个测试通过
- `cd web && pnpm -F @agent/web typecheck`：通过
- `cd web && pnpm -F @agent/web build`：通过
