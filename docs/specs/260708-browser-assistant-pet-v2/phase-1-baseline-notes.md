# 阶段一基线备注

## 结论

bot 2.0 第一轮实现应该复用现有 1.0 浏览器助手链路，只替换网页内入口和视觉呈现。阶段一未发现需要新增第二套 `bindings`、`groupAssistantContexts`、`tabToAssistantGroup`、pending navigation 或新 tab 接管状态的理由。

建议第一轮在 `browser-extension/visual-indicator.js` 内演进 bot 悬浮层，或先拆出只负责渲染和状态转换的薄模块，再由 `visual-indicator.js` 装配。无论采用哪种文件组织方式，消息来源仍以 1.0 的 background/content script 通道为准。

## 复用的 1.0 连接和会话链路

- 插件图标入口：`chrome.action.onClicked` 当前会同时调用 `ensureGroupAssistantContext(tab)`、`chrome.sidePanel.open()` 和 `chrome.sidePanel.setOptions()`。
- 当前页面上下文：`ensureGroupAssistantContext(tab)` 负责 `ensureTabGroup()`、写入 `groupAssistantContexts` / `tabToAssistantGroup`、展示静态连接提示，并同步 side panel 状态。
- 会话绑定：`bindSessionToTab(tabId, sessionId, tab)` 复用 `ensureGroupAssistantContext()` 和 `updateGroupAssistantSession()`，再通过 WebSocket `bind` 消息向服务端注册。
- side panel 打开：`openSidePanelForGroupTab(tabId)` 已负责启用并打开同组 side panel，bot 点击连接当前页时不应默认调用它。
- 停止控制：content script 发送 `STOP_AGENT`，background 侧调用 `userUnbind(tabId)` 清理当前 group/tab/session 绑定。

## 复用的新 tab 接管链路

- 动作记录：`recordPendingNavigationAction()` 只为 click、choose、select 和 Enter/Return key 记录由智能体动作触发的 pending navigation。
- 候选识别：`webNavigation.onCreatedNavigationTarget`、`tabs.onCreated` 和 `tabs.onUpdated` 都会进入 `maybeAttachAgentOpenedTab()` 或 `maybeAttachPendingOpenedTab()`。
- 接管执行：`maybeAttachAgentOpenedTab()` 校验 pending action 和当前 `bindings` 后，调用 `attachOpenedTabToSessionGroup()` 和 `bindSessionToTab()`。
- group 继承：`attachOpenedTabToSessionGroup()` 会把新 tab 加入原 Blade group，继承 `bindings`、`tabToAssistantGroup` 和 `groupAssistantContexts`，并通知服务端 `group_tabs_changed`。

bot 常驻入口不能让用户手动打开的新 tab 自动连接。只有 1.0 已经记录 pending navigation 的智能体动作，才继续走现有新 tab 接管。

## 复用的 1.0 视觉消息

`browser-extension/visual-indicator.js` 已经接收并处理以下消息，可作为 bot 状态适配层的输入：

- `SHOW_STATIC_INDICATOR` / `HIDE_STATIC_INDICATOR`：现有静态连接提示，2.0 可替换为收起 bot 入口或已连接状态。
- `SHOW_AGENT_INDICATORS` / `HIDE_AGENT_INDICATORS`：现有操作态开关，2.0 可映射为 bot 工作态和回落态。
- `UPDATE_PHANTOM_CURSOR`：现有虚拟鼠标位置，2.0 应以该位置作为 bot 操作锚点。
- `SET_CURSOR_DRAGGING`：现有拖拽/按压状态，2.0 可映射为轻量动作反馈。
- `SET_AGENT_INTENT` / `CLEAR_AGENT_INTENT`：现有意图气泡文案，2.0 可替换为 bot 风格气泡。
- `HIDE_CONTROL_LAYER` / `SHOW_CONTROL_LAYER`：截图和页面读取时隐藏/恢复控制层。
- `HIDE_FOR_TOOL_USE` / `SHOW_AFTER_TOOL_USE`：工具执行前后隐藏/恢复停止控件。

## 可迁移的离线原型片段

离线原型可以迁移以下前端片段，但不能直接复制整份 HTML：

- 机器人头部、天线、眼睛状态、轻微浮动和状态灯动画。
- 虚拟鼠标尖端作为原点，机器人身体稳定停在右上侧的定位方式。
- 锚定机器人附近并自动左右翻转的气泡布局。
- 确认气泡中的“确认”和“取消”按钮样式。
- 贴边收起入口和轻量展开交互。
- 轻量输入区、快捷任务按钮和状态文案。
- `ba-pulse`、`ba-glow`、`ba-rise`、`ba-scan` 等低成本动画思路。

需要移除或避免迁移的部分：

- 模拟业务应用、模拟任务列表、演示流程和日志面板。
- 原型内自驱动的 `runFlow()`、模拟确认、模拟点击和模拟输入逻辑。
- 任何独立于 1.0 连接、tab 绑定、动作执行和风险判断之外的状态来源。

## 第一轮实现边界

- 新增 `bot:connectCurrentTab` 只能作为用户点击 bot 的入口消息，background 侧应复用 `ensureGroupAssistantContext()` 及现有绑定链路。
- 不新增第二套 `bindings`、group context、pending navigation、opened tab candidate 或新 tab 接管逻辑。
- 不新增独立浏览器动作执行器，不重写 click、fill、select、scroll、navigate、new tab 等命令。
- bot 渲染层只消费现有连接状态、虚拟鼠标、意图气泡、隐藏恢复和停止控制消息。
- 点击 bot 连接当前页不应默认打开 side panel；只有用户点击“展开完整助手”时才打开现有 side panel。
