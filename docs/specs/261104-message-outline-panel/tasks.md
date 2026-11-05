# 实施计划

- [ ] 1. 服务端扩展 turn-index 目录接口
  - `ba/internal/server/turn_index.go`：为每个用户发言条目找到其后（下一个用户发言之前）的 root assistant 轮，取其 `PostChatFollowup.Recaption` / `FinalArtifacts`，输出 `recaption`、`artifacts`、`entries`（缺省时省略）。
  - 处理用户连续发言、中间无 assistant 回复的轮（recaption / artifacts 置空）。
  - `ba/internal/server/turn_index_test.go`：补断言，覆盖 recaption 透出、无小结轮、连续发言轮。
  - _需求：需求 4_

- [ ] 2. SDK 类型扩展
  - `web/packages/agent-client/src/resources/sessions.ts`：`SessionTurnIndexItem` 增加 `recaption?`、`artifacts?`、`entries?`；`getSessionTurnIndex` 的映射透传。
  - agent-client 解析测试。
  - _需求：需求 4_

- [ ] 3. use-turn-navigation 扩展（agent-react）
  - `web/packages/agent-react/src/hooks/use-turn-navigation.ts`：`TurnNavItem` 增加可选 `recaption` / `artifacts` / `entries`；`loadTurnIndex` 映射透传；`turnNavItemsFromMessages` 兜底不产生这些字段。
  - agent-react 测试：透传正确、兜底降级。
  - _需求：需求 2、需求 4_

- [ ] 4. ChatInput 入口
  - `web/packages/agent-react/src/rich-input/ChatInput.tsx`：在 action menu（+ 菜单）「创建后台任务」附近新增「消息脉络」项，`onCommand("open_message_outline")`。
  - 显示条件：`activeSessionId` 存在、`!lite`。
  - _需求：需求 1_

- [ ] 5. 右侧 Panel 接入 outline 页签
  - `web/apps/web/src/agent/stores/ui-store.ts`：`ActiveRightTab` 加 `"outline"`。
  - `web/apps/web/src/components/layout/RightPanel.tsx`：tabs 加 `["outline", "脉络"]`，`effectiveTab === "outline"` 渲染 `MessageOutlinePanel`。
  - `web/apps/web/src/components/layout/FileAreaTabBar.tsx` 与 `right-panel/tab-resolution.ts`：补 outline 的 FileAreaTab 与 meta。
  - _需求：需求 1_

- [ ] 6. MessageOutlinePanel 组件（内置 Web）
  - 新增 `web/apps/web/src/components/layout/MessageOutlinePanel.tsx`：用 `useTurnNavigation` 的 items 渲染脉络列表（小结卡片、产物列表、默认收起、展开后逐条列出段内用户发言），点击发定位信令。
  - 宿主侧监听 `blade:session-action` 打开 outline：`setActiveRightTab("outline", sessionId)` + `setRightPanelCollapsed(false)`。
  - 组件与交互测试。
  - _需求：需求 2、需求 3_

- [ ] 7. 端到端验证
  - 从 + 菜单打开脉络 → 列表显示每轮小结 → 点击早轮长会话上翻定位成功 → 高亮该消息。
  - 验证流式/历史两条通道下脉络目录一致。
  - _需求：需求 1、需求 2、需求 3_
