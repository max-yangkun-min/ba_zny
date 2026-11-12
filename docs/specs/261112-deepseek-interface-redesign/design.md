# 技术设计

## 1. 架构概览与设计不变量

本次升级严格遵循「先共享 SDK、后各端宿主」的聊天分层边界：

- **`@blade-hq/agent-client`**：持有 `AgentSession.send` 的 0ms 乐观消息插入与异常精确回滚，保持 `PreparedSend` / `DeliveryReceipt` / `client_request_id` 去重与队列投影不变量（PA 主链路 I1–I5 零破坏）。
- **`@blade-hq/agent-react`**：提供跨宿主复用的极简胶囊输入舱（`ChatInput`）、五态单槽主动作按钮、三段式流光计时 `ChatLoadingIndicator`、对话列对称拖拽调宽（`useChatColumnWidth` + 左右 `col-resize` 轨道）、回合过程组折叠与回合末交付文件卡（`FileDeliveryCards`），以及未挂载宿主顶栏时的会话操作内建兜底。
- **`web/apps/web`**：下线全局三模式 UI，改为默认纯「对话」视图 + 按需从右上角 `···` 唤醒的「轨迹」视图（`[对话 | 轨迹 ×]`），统一收敛右上角 `SessionSettingsMenu`，修复 `DeveloperMessageList` 流式手动上滚被拉回底部的缺陷并补齐悬浮「回到底部」，打通首页首条消息即时切入会话的无缝体验。

### 硬性不变量

- **U1（流式与历史一致）**：过程组折叠摘要、本轮产出与改动文件卡完全由消息/工具调用投影纯函数派生，WebSocket 实时流式输出与刷新后 REST 历史加载产出一致的 DOM 结构。
- **U2（PA 与 SDK 投递契约不变）**：`AgentSession.send` 提前乐观上屏仅调整本地 UI 投影与 `getAppContext()` 的先后顺序，失败走同一 `rollbackOptimisticSend` 路径，不改变 `chat:send` 载荷、`client_request_id` 幂等、运行中排队/插话及问题归属（I1–I5）。
- **U3（零功能丢失且外层极简）**：`ChatInput` 与 `HomeInput` 外层加号旁不常驻暴露模型、先出方案或连接器胶囊；原 19 项模式开关与 `+` 号菜单能力全部归位至精简 `+` 子菜单、右上角 `···` 菜单、侧栏折叠「更多」或通用设置。
- **U4（离线计划部署兼容）**：`TextShimmer` 流光、弧形旋转、呼吸动效与图标全部采用本地 CSS 与仓库既有图标实现，不引入任何外部 CDN。

### 覆盖面扫描（消费方清单）

| 消费方 | 触达路径 | 接线与兼容处理 |
| :--- | :--- | :--- |
| 内置 Web 主聊天 / 软件工厂 / 工作台 / 技能测试 | `CenterPanel` → `ChatView` → `ChatPanel` | 自动获得极简输入舱、拖拽调宽、三段式 Loading、交付文件卡；顶栏 `SessionSettingsMenu` 统一承接会话操作与「轨迹」唤醒 |
| 内置 Web 首页 | `HomePage` → `HomeContent` → `HomeInput` + `useCreateSession` | 同步极简胶囊输入舱，普通会话创建后立即导航并乐观回显首条消息 |
| 移动端 Web | `MobileChatPage` / `MobileHomePage` | 移除 `lite` 分支，窄屏自动隐藏桌面列宽拖拽条，保留 `SessionSettingsMenu` |
| 浏览器扩展侧栏 | `browser-extension/src/sidepanel/chat-surface.tsx` | 复用 `ChatPanel` 与 `ChatInput`；窄侧栏自动隐藏拖拽条，通过 `ChatPanel` 内建会话菜单保持命令可达 |
| 独立 SDK 示例与业务应用 | `examples/react-sdk-example`、`apps/trade-advisor` | `ChatView` / `AgentChat` 保持公开 Props 兼容 |
| Personal Agent | `apps/personal-agent` | 消费 `AgentSession` 与工具/连接器子包，I1–I5 投递与恢复契约保持不变 |

---

## 2. 关键交互与状态流转

```mermaid
flowchart LR
  S0["点击发送 / Enter"] --> S1["T+0ms 乐观插入用户气泡\nisStreaming=true + 800ms 旋转确认弧"]
  S1 --> S2["异步读取 getAppContext / 首页后台上传与发消息\n失败则精确回滚并保留草稿"]
  S1 --> S3["T+100ms ChatLoadingIndicator\n呼吸图标 + 15° TextShimmer + 实时秒表"]
  S3 --> S4["流式工具预备与过程组更新\n展示当前工具描述与累计耗时"]
  S4 --> S5["正文输出完成\n折叠过程组 + 挂载本轮产出与改动文件卡"]
```

### 2.1 对话列宽拖拽（`--blade-chat-width`）
- 存储键：`localStorage["blade-chat-column-width"]`，默认 `780`（px），边界 `[640, 1200]`，运行时再与容器可用宽度 `containerWidth - 64` 取 `Math.min`。
- 在 `ChatPanel` 的「对话」视图外层注入 `--blade-chat-width: ${effectiveWidth}px`；左右两侧距内容列外沿 `24px` 处挂载 `10px` 宽 `col-resize` 手柄（`轨迹` 视图与 `< 900px` 容器隐藏），拖拽期间通过 `setPointerCapture` 实时更新宽度，双击恢复 `780px`。

### 2.2 默认隐藏的「轨迹」双视图状态
- 新增轻量会话视图状态（`useTrajectoryViewStore`，同时在原 `render-mode-store.ts` 保留向后兼容读取接口以避免外部测试断裂，默认始终为 `"normal"` 对话态，`?view=trajectory` 或 `?render_mode=developer` 自动唤醒轨迹态）。
- `trajectoryAwakenedBySession[sessionId]` 默认 `false`：日常顶栏不渲染 `[对话 | 轨迹 ×]`；从 `SessionSettingsMenu` 点击「查看执行轨迹」后置为 `true` 并激活轨迹视图；点击切换器右侧 `×` 关闭轨迹视图并重新隐藏切换器。

### 2.3 「轨迹」视图（`DeveloperMessageList`）流式滚动所有权修复
- 根因：原 `useDeveloperScroll` 的 `onScroll` 在 `isBusy === true` 时提前 `return`，导致流式期间用户手动上滚未将 `followBottom.current` 置为 `false`，后续 `turns` 更新在 `useLayoutEffect` 中反复把 `scrollTop` 拉回 `scrollHeight`。
- 修复：在 `onScroll` 中统一根据距底距离（`< 80px` 视为吸底、`> 120px` 且非程序自身锚定回声视为用户主动上滚）同步更新 `followBottom.current` 与 `isAtBottom` 状态，并在 `!isAtBottom` 时渲染悬浮「回到底部」按钮，点击平滑滚到底部并恢复 `followBottom.current = true`。

---

## 3. 测试与验证策略

1. **`@blade-hq/agent-client` 单元测试**：验证 `AgentSession.send` 在异步 `getAppContext` 完成前已同步写入乐观用户消息，以及 `getAppContext` 抛错时乐观消息完整回滚且不发 `chat:send`。
2. **`@blade-hq/agent-react` 单元测试**：
   - 列宽计算与边界夹紧、持久化与双击重置测试；
   - `ChatLoadingIndicator` 阶段文案与计时渲染测试；
   - `ChatInput` 极简胶囊外层结构、精简 `+` 菜单、五态主按钮（含中断后「继续生成」）测试；
   - `FileDeliveryCards` 新建/更新识别及与 `PostChatFollowup` 去重测试。
3. **`@agent/web` 单元测试与构建验证**：
   - `DeveloperMessageList` 流式期间手动上滚不被拉回底部 +「回到底部」按钮恢复跟随测试；
   - `SessionSettingsMenu` 收纳项与唤醒「轨迹」视图测试；
   - `pnpm --filter ... test`、`typecheck` 与 `pnpm build` 生产构建验证。
