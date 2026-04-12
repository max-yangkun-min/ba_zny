# 审查结论：260412 UI Enhancements

## 主要发现

1. `D-01` 的 token 压力计算前提错误。现有前端类型把 `usage` 定义为 `Record<string, unknown> | null`，并没有保证 `prompt_tokens` / `completion_tokens` 一定存在；后端投影测试里稳定断言的是 `total_tokens`。对应证据见 `web/packages/core/src/schemas/projection.ts:34-46`、`tests/test_projection_builder.py:158-163`。`design.md` 已改为“读取最新 assistant turn 的 usage，并按 `prompt/input`、`completion/output`、`total_tokens` 做多 key 降级”，不再做跨 turn 累加。

2. 原方案让 registry 直接替换整个 `ToolCallBlock`，会破坏现有特殊分支。当前 `ToolCallBlock` 里除了通用折叠壳，还负责 `AskUserQuestion` 专用卡片和 `resourceHTML` 预览/内联渲染，见 `web/packages/core/src/components/chat/ToolCallBlock.tsx:100-129`、`163-220`。`design.md` 已改为“保留统一外壳，只把 expanded body 交给专属 renderer”。

3. `D-02` 的工具名映射和现有代码不一致。`display-utils.ts` 当前只标准化 `Bash`、`BgBash`、`Read`、`Write`、`Edit`、`Ls`、`Grep` 等名称，见 `web/packages/core/src/components/chat/display-utils.ts:3-40`；后端真实搜索工具是 `WebSearch` / `WebFetch`，文件系统工具是 `Ls` 而不是 `Glob`，见 `host/src/blade_agent/host/tool_host/file_ops.py:332-415`、`host/src/blade_agent/host/tool_host/search.py:119-149`。`design.md` 已补成“标准化名称 + 真实后端名称”双层 lookup，并把 `WebSearch` / `WebFetch` 纳入映射。

4. `D-03` 原本把 `MessageList` 外层改成 rail + 消息区横向 flex，这和现有 `StickToBottom` 结构不兼容。当前 `MessageList` 的根节点就是滚动容器，`ScrollToBottomButton` 和自动吸底都依赖这层，见 `web/packages/core/src/components/chat/MessageList.tsx:143-217`。另外项目里已有一处明确说明：嵌套滚动容器下不能直接按 viewport 做可见性判断，见 `web/apps/web/src/components/ship-attack/center/SteppedMessageView.tsx:103-140`。`design.md` 已改为保留 `StickToBottom` 根结构，在内容区内部做双列布局，并复用滚动容器探测 + rAF 节流的高亮方案。

5. `D-04` 不能直接把输入历史 hook 同时接到 `ChatInput` 和 `HomeInput`。`ChatInput` 具备稳定 `sessionId`，而 `HomeInput` 只有本地草稿和发送回调，没有会话隔离条件，见 `web/packages/core/src/components/chat/ChatInput.tsx:749-777`、`web/apps/web/src/components/home/HomeInput.tsx:427-445`。`design.md` 已收敛为“仅在 `ChatInput` 接入会话级输入历史”，避免违反“按会话隔离”的设计决策。

6. `D-05` / `D-06` 原设计遗漏了现有依赖与导出链路。`main.tsx` 已经引入 `@sentry/react`，适合直接复用做应用级崩溃兜底，见 `web/apps/web/src/main.tsx:1-15`、`62-110`；但当前 `@agent/web` 并没有 `sonner`，`main.tsx` 也没有 `Toaster`，见 `web/apps/web/package.json:12-55`。另外 `GlobalHeader` 要读取连接状态，现有 `@agent/core` 入口并未导出该 store，见 `web/packages/core/src/index.ts:93-100`。`design.md` 已补上 `AppCrashBoundary`、`sonner`、`Toaster` 和 `useConnectionStore` 导出。

7. `D-07` 原方案引用了并不存在的 `defaultCollapsed` prop，也遗漏了“耗时”数据链路。当前 `AssistantTurnBlock` 只有 `isLastTurn` / `forceExpanded` 等 props，见 `web/packages/core/src/components/chat/AssistantTurnBlock.tsx:25-60`；而 `ChatMessage` 也没有 `duration_ms`，`projectionToMessage()` 目前不会透传该字段，见 `web/packages/core/src/schemas/message.ts:59-73`、`web/packages/core/src/stores/chat-store.ts:96-170`。`design.md` 已改为复用现有自动展开条件，并显式补上 `duration_ms` 从 `TurnProjection` 到 `ChatMessage` 的透传。

## 仍需确认的约束

1. rail 条目里的“时间戳”目前没有可靠数据源。现有 projection 没有 turn 级时间字段，因此首版只能展示“第 N 轮”或状态标签。若产品坚持显示时间，需要后端补字段。

2. 工具调用统一外壳中的“耗时”目前也没有数据源。现有 `ToolCallInfo` / `ToolCallProjection` 没有 per-tool duration；这一项如果要做，需要额外的投影字段。

3. “移除现有 `alert()` 调用”这条需求超出了本次审查文件范围。仓库里仍有多处 `alert()` 分布在 Studio、Workspace 等模块；当前修订后的设计没有再错误声称“本批顺手全量移除”。

4. Web 前端当前没有现成的组件测试基建。原设计里把 hook 单测当成默认能力不成立；现在已经在 `design.md` 里改成 `pnpm lint`、`pnpm typecheck` 加手工回归。

## 结论

`design.md` 已按现有实现修正为可落地版本，关键兼容性问题都已消除，后续实现只要按照修订后的文件清单与数据约束推进即可。剩余风险主要集中在“后端尚未提供的数据字段”，已经在设计中转成显式降级策略或后续依赖说明。

---

## 2026-04-12 实现审查补充

### 已修复问题

1. `R-01 resourceHTML 预览会话串线`

   `ResourceHtmlPreview` 原先从全局 store 读取 `activeSessionId`，导致用户切换会话后，旧预览 iframe 内的交互仍可能把事件发到“当前活动会话”，出现错会话写入输入框、错会话追加上下文、错会话发消息的问题。

   修复：
   - 在 `PreviewTarget` 上补充 `sessionId`
   - `ToolCallBlock` 推送 preview artifact 时显式携带 `resolvedSessionId`
   - `PreviewPanel -> ResourceHtmlPreview` 透传该 `sessionId`
   - `resourceBridgeDispatch()` 额外校验 `sessionId === activeSessionId`，非当前会话的 bridge 消息直接丢弃

2. `R-02 resourceHTML 可自动触发 sendMessage`

   新增的 `resourceHTML` bridge 只校验了 `event.source`，任何工具生成的 HTML 只要在 iframe 内执行脚本，就能在页面加载后直接 `postMessage({ action: "sendMessage" })`。这相当于把“发送消息”暴露给了不受信任的 HTML，存在明显的注入风险。

   修复：
   - `ResourceHtmlIframe` 和 `ResourceHtmlPreview` 都增加了 bridge action 白名单校验
   - `sendMessage` 额外要求最近的用户激活（`navigator.userActivation` / 最近交互窗口）才允许透传
   - 未通过校验的 bridge 消息静默忽略

   结果：resourceHTML 仍可保留交互能力，但不能在无用户参与的情况下自动向智能体发消息。

3. `R-03 MessageList 的回合测量会在每次渲染后重复调度`

   `MessageList` 新增了回合导航和粘性状态条后，需要对当前可见回合做测量；但初版 effect 写法会在每次 render 后都安排一次 `requestAnimationFrame` 测量，容易在流式渲染期间产生额外 DOM 查询。

   修复：
   - 引入 layout signature，只在消息布局发生变化时重新调度测量
   - 保留 scroll/resize 的被动监听，不影响导航高亮正确性

4. `R-04 GlobalHeader 的复制状态定时器未清理`

   分享链接复制后直接 `setTimeout()` 重置 `copied`，组件卸载时没有清理，属于轻量但真实的生命周期泄漏点；同时 reset copied 的 effect 也留了不必要的 lint 噪音。

   修复：
   - 用 `ref` 持有复制重置定时器并在卸载时清理
   - 用显式的 share scope 追踪当前会话/分享状态，避免新增 lint warning

### 复核结论

- 未发现新的 `dangerouslySetInnerHTML` / `innerHTML` 风险点。当前新增代码中唯一的 `dangerouslySetInnerHTML` 仍是本地语法高亮输出，维持原有注释与边界。
- 新增 Zustand 用法与现有项目模式一致：状态仍通过 store action 收口，跨组件事件分发走 `resourceBridgeDispatch()`，没有在 render 阶段直接写 store。
- 新增 UI 组件均满足 Biome / TypeScript / 构建要求，没有引入新的 lint warning。

### 验证结果

已执行：

- `cd web && pnpm lint`
- `cd web && pnpm typecheck`
- `cd web && pnpm build`

结果：

- `lint` 通过，但仓库中仍有 7 个历史 warning，均不由本次修复引入
- `typecheck` 通过
- `build` 通过

### 剩余风险

1. `pnpm build` 仍有 Vite 的大 chunk 提示（`index`、`markdown-renderer`、`syntax-highlighter`、`ExcelPreview` 等），这是既有体积问题，不是本轮修复引入；后续如果继续做前端性能专项，建议按页面或渲染器拆 chunk。

2. `pnpm lint` 现存 7 个 warning 位于：
   - `web/apps/web/src/components/ship-attack/right/FileCard.tsx`
   - `web/apps/web/src/fixtures/chat-mock.ts`
   - `web/packages/collab-editor/src/components/CollabEditor.tsx`
   - `web/packages/collab-editor/src/stores/co-edit-store.ts`
   - `web/packages/core/src/components/chat/AgentLoopBlock.tsx`
   - `web/packages/core/src/components/chat/MessageFileAttachmentList.tsx`

   这些 warning 为本次审查前已存在，未在本轮范围内顺手清理。

### 建议提交信息

- `fix(ui): 绑定 resource html 预览到正确会话`
- `fix(ui): 阻止 resource html 在无用户操作时自动发消息`
- `fix(ui): 减少消息导航的重复布局测量`
- `fix(ui): 清理全局头部复制状态的定时器`
