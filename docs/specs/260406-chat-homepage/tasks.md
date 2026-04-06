# 实施计划

- [x] 1. session-store 新增 clearActiveSession
  - 在 `web/packages/core/src/stores/session-store.ts` 新增 `clearActiveSession()` action
  - 置 `activeSessionId = null`，通知 socket 取消订阅（调用 `onSessionChange?.(null)`）
  - _需求：需求 1、需求 2_

- [x] 2. 路由重构 + ChatRouteBridge
  - 新建 `web/apps/web/src/components/layout/ChatRouteBridge.tsx`
  - 修改 `web/apps/web/src/App.tsx`：添加 `/chat`、`/chat/:sessionId` 路由，默认重定向到 `/chat`
  - ChatRouteBridge 负责：URL sessionId → store 同步、无效 sessionId 回退、loading 状态
  - 更新 `SkillCreatorPage.tsx` 和 `SkillTestPage.tsx` 中的 `/` 引用为 `/chat`
  - _需求：需求 1_

- [x] 3. 首页布局 + 侧边栏
  - 新建 `web/apps/web/src/pages/HomePage.tsx`：两面板容器（HomeSidebar + HomeContent）
  - 新建 `web/apps/web/src/components/home/HomeSidebar.tsx`：品牌 Logo、导航项（对话/创建技能）、会话历史列表、用户信息
  - 进入首页时调用 `clearActiveSession()`
  - 导航项使用 wouter Link，历史项点击 navigate 到 `/chat/{id}`
  - 视觉样式对照 Pencil 设计稿（studio.pen 节点 Efx8L）
  - _需求：需求 2、需求 6_

- [x] 4. 首页主内容区
  - 新建 `web/apps/web/src/components/home/GreetingHeader.tsx`：品牌图标 + 时间感知问候语 + 副标题
  - 新建 `web/apps/web/src/components/home/HomeInput.tsx`：简化输入框，textarea + 附件 + 规划模式 + 模型选择 + 发送按钮，工具按钮带文字标签
  - 新建 `web/apps/web/src/components/home/QuickScenarioCards.tsx`：胶囊形场景卡片（合同审查/数据分析/报告撰写/信息检索/更多场景）
  - 新建 `web/apps/web/src/components/home/HomeContent.tsx`：组装以上组件，垂直居中
  - 视觉样式对照 Pencil 设计稿（studio.pen 节点 Efx8L）
  - _需求：需求 3、需求 4、需求 5_

- [x] 5. 首页发送消息流程
  - HomeInput onSend → createSession → updateSessionIntent(前20字) → 如有 planning mode 则 setMode → navigate(/chat/{id})
  - 通过 setRewindDraft 或 appendDraftText 将消息内容带入新会话
  - 快捷卡片点击 → 填充 HomeInput textarea
  - _需求：需求 1、需求 5_
