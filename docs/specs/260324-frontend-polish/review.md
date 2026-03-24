# 前端变更审查结论

## 结论

本次 `git diff` 未发现新增的高风险安全问题，但确认存在 4 个会导致行为回归或性能退化的问题，均已修复。

## 已修复问题

### 1. `useSkills()` 被重复挂载时会重复请求 Skill Registry

- 问题：`ChatInput` 和 `SkillStatusBar` 会各自调用一次 `useSkills()`，导致同一页面重复请求 `/api/skills`，并可能出现加载态和错误态不一致。
- 修复：在 `web/packages/core/src/hooks/use-skills.ts` 增加模块级缓存和 in-flight promise 复用，多个组件共享同一次请求结果。
- 影响：消除重复网络请求，避免状态条和 slash skill 菜单显示不同步。

### 2. 流式缓冲仍是 “每个 session 一份”，并行 loop 会互相覆盖

- 问题：`chat-store` 只有一份 `streamingText/streamingReasoning`，父 loop 与子智能体 loop 同时产出 delta 时会互相清空和串流。
- 修复：在 `web/packages/core/src/stores/chat-store.ts` 改为 `sessionId -> loopName -> { text, reasoning }` 的 per-loop 缓冲结构；`use-chat.ts` 和 `MessageList.tsx` 同步改为渲染多个实时 loop。
- 影响：并行子智能体和根对话可以稳定同时流式显示，不再互相覆盖。

### 3. 历史加载重建 `agentLoops` 会残留脏状态，并且按顺序匹配不稳定

- 问题：
  - 切到一个没有子 loop 的 session 时，旧 session 的 `agentLoops` 不会被清空。
  - 仅按出现顺序把子 loop 绑定到 root `Agent` tool call，在刷新历史或存在嵌套 loop 时容易绑错。
- 修复：在 `web/packages/core/src/stores/session-store.ts` 统一调用 `setAgentLoops(id, rebuildAgentLoops(...))`，确保空结果也会清空；重建逻辑改为按 root `Agent` 调用的开始/结束时间窗口匹配子 loop 首条消息时间，而不是只按顺序猜测。
- 影响：会话切换后不再错误隐藏消息，刷新历史时父子绑定更稳定。

### 4. `AgentLoopBlock` 只展示子工具调用，且依赖 active session 的隐式上下文

- 问题：
  - 子智能体的思考文本和回复文本没有渲染到折叠面板里，只有 tool call。
  - `ToolCallBlock` 依赖 `activeSessionId` 推断 session，后续一旦脱离当前视图复用就会读错上下文。
- 修复：
  - 在 `web/packages/core/src/components/chat/AgentLoopBlock.tsx` 增加对子 loop 消息正文、reasoning 和实时流式预览的展示。
  - 在 `MessageBubble.tsx`、`ToolCallBlock.tsx`、`MessageList.tsx` 显式透传 `sessionId`。
- 影响：子智能体面板现在能展示完整的子消息内容，组件行为不再依赖全局 active session。

## 安全与性能结论

- 安全：未发现本次 diff 新增的鉴权绕过、XSS 注入或敏感信息泄露问题。
- 性能：已修复最明显的两处退化点：
  - 重复请求 Skill Registry
  - `MessageList` 里用 `Set` 作为 selector 返回值导致的无意义重渲染

## 验证

- 已通过定向检查：
  - `pnpm --dir web exec biome check packages/core/src/hooks/use-skills.ts packages/core/src/hooks/use-chat.ts packages/core/src/stores/chat-store.ts packages/core/src/stores/session-store.ts packages/core/src/components/chat/ChatView.tsx packages/core/src/components/chat/MessageList.tsx packages/core/src/components/chat/MessageBubble.tsx packages/core/src/components/chat/ToolCallBlock.tsx packages/core/src/components/chat/AgentLoopBlock.tsx`
- 仓库级检查未通过，但属于现有环境/无关文件问题：
  - `pnpm --dir web typecheck` 被现有 TypeScript 配置报错阻塞（`moduleResolution` / `resolveJsonModule` 不兼容）
  - `pnpm --dir web lint` 被仓库中其他未改文件和 Biome/Tailwind 解析配置问题阻塞
