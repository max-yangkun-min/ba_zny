# 技术设计文档

## 简介

浏览器助手 2.0 是现有浏览器控制能力之上的 bot 悬浮助手体验层。它不重写 1.0 的登录、页面连接、页面读取、点击、输入、选择、滚动、跳转和新 tab 接管逻辑，而是在现有 `browser-extension` 的授权、连接、会话、虚拟鼠标、意图气泡、页面高亮和停止控制之上，新增常驻入口、快速任务面板和角色化状态表达。首次安装后，插件图标仍负责打开 side panel 和完成登录；登录成功后，网页右下角 bot 机器人成为日常连接当前页面的轻量入口。连接入口从“点击插件图标”换成“点击 bot 机器人”，底层仍走 1.0 同一套 tab/group/session 绑定和服务端注册链路。

第一阶段以 `docs/specs/260708-browser-assistant-pet-v2/悬浮助手原型-可离线打开.html` 为视觉与交互参考，复用其中已经验证过的机器人外观、轻量对话界面、贴边收起、气泡定位和状态动画思路，但需要整理为产品代码，去除原型中的模拟业务应用、模拟任务数据和演示流程。

## 架构概览

```mermaid
flowchart LR
  Page[当前网页] --> Content[Content Script: bot 悬浮层]
  Content --> Renderer[bot 渲染层]
  Content --> Adapter[1.0 事件适配层]

  Background[background.js] --> Content
  Background --> WS[/api/browser/ws]
  Background --> SidePanel[现有 side panel]

  WS --> Agent[bot Server / Agent]
  SidePanel --> CoreChat[现有消息列表和会话]

  Adapter --> Renderer
  Renderer --> User[用户]
  User --> Renderer
  Renderer --> Background
```

### 分层职责

- **background.js**：继续作为浏览器扩展的控制中心，负责登录状态、WebSocket 连接、tab/group/session 绑定、side panel 打开、浏览器动作执行和向 content script 分发控制事件。
- **visual-indicator.js / bot 悬浮层**：承载网页内的视觉反馈。2.0 第一阶段可以在现有 `visual-indicator.js` 上演进，也可以拆出新的 `ba-overlay` 模块后由 `visual-indicator.js` 装配。
- **bot 事件适配层**：把 1.0 的 `SHOW_AGENT_INDICATORS`、`UPDATE_PHANTOM_CURSOR`、`SET_AGENT_INTENT`、`SET_CURSOR_DRAGGING`、`SHOW_STATIC_INDICATOR`、`HIDE_*` 等消息转换为 bot 状态输入。
- **bot 渲染层**：只关心状态、位置、文案和动作回调，负责机器人、轻量面板、意图气泡、确认气泡、收起入口和动画。
- **现有 side panel**：继续承载完整助手、消息列表、历史记录和长任务详情。2.0 不重做 side panel 的聊天 UI。

## 现有能力复用

当前 1.0 已具备以下能力，2.0 必须优先复用：

- 插件图标打开 side panel、side panel 登录、token 保存和登录状态刷新。
- `background.js` 中的 `/api/browser/ws` WebSocket 通道、`bindings`、`groupAssistantContexts`、tab group 绑定和断线重连。
- `ensureGroupAssistantContext()`、`bindSessionToTab()`、`openSidePanelForGroupTab()`、`maybeAttachAgentOpenedTab()`、`attachOpenedTabToSessionGroup()` 等现有 tab/session 管理和新 tab 接管逻辑。
- `visual-indicator.js` 中的虚拟鼠标、意图气泡、停止按钮、静态连接提示和控制层隐藏/恢复。
- `runCommand()` 及其下游 CDP/DOM 执行动作，包括 click、drag、select、fill、upload、choose、type、key、navigate、new_tab、scroll。
- 现有 side panel React 应用的消息列表、任务历史、会话恢复和授权流程。

2.0 新增的内容主要是体验入口和渲染方式：

- 登录成功后的网页内 bot 常驻入口。
- 可连接页面的 bot 收起入口。
- 点击 bot 后触发 1.0 当前页面连接流程的体验。
- 网页内轻量快速任务面板。
- bot 跟随虚拟鼠标的角色化展示。
- bot 风格意图气泡和确认气泡。
- 可替换的外观主题边界。

## 模块设计

### BAOverlayController

位置建议：`browser-extension/src/ba-overlay/`，如果第一阶段为了减少构建改动，也可以先由 `browser-extension/visual-indicator.js` 直接装配。

职责：

- 初始化 bot 悬浮层。
- 接收来自 `chrome.runtime.onMessage` 的 1.0 控制消息。
- 维护 bot 当前状态。
- 调用渲染层更新 UI。
- 向 `background.js` 发送用户操作，如连接当前页、停止控制、打开完整助手、提交快速任务。
- 连接当前页时只触发 1.0 既有连接流程，不维护第二套 tab 绑定状态。

### BAOverlayState

bot 状态需要稳定、可测试，避免业务逻辑依赖具体 DOM 结构。

```ts
type BAStatus =
  | "hidden"
  | "collapsed"
  | "connecting"
  | "connected"
  | "panel"
  | "viewing"
  | "found"
  | "ready"
  | "confirm"
  | "working"
  | "done"
  | "problem"
  | "mini";

type BACursorState = {
  visible: boolean;
  x: number | null;
  y: number | null;
  dragging: boolean;
};

type BABubbleState = {
  kind: "intent" | "confirm" | "result" | "error" | null;
  text: string;
  detail?: string;
  riskLevel?: "low" | "medium" | "high";
};

type BAOverlayState = {
  status: BAStatus;
  connected: boolean;
  connectable: boolean;
  panelOpen: boolean;
  cursor: BACursorState;
  bubble: BABubbleState;
  pageTitle?: string;
  pageUrl?: string;
  suggestions: string[];
};
```

### BAEventAdapter

适配层把现有消息转换为状态变更。

| 现有消息 | 2.0 状态响应 |
| --- | --- |
| `SHOW_STATIC_INDICATOR` | `connected` 或 `collapsed`，展示 bot 入口而不是底部静态 pill |
| `HIDE_STATIC_INDICATOR` | 根据页面可连接性进入 `collapsed` 或 `hidden` |
| `SHOW_AGENT_INDICATORS` | 进入 `working`，显示 bot、虚拟鼠标和停止入口 |
| `HIDE_AGENT_INDICATORS` | 操作结束，回到 `connected`、`panel` 或 `collapsed` |
| `UPDATE_PHANTOM_CURSOR` | 更新虚拟鼠标位置，bot 身体跟随虚拟鼠标尖端 |
| `SET_CURSOR_DRAGGING` | 更新拖拽/按压状态，渲染轻量动作反馈 |
| `SET_AGENT_INTENT` | 显示 bot 风格意图气泡 |
| `CLEAR_AGENT_INTENT` | 清空或淡出气泡 |
| `HIDE_CONTROL_LAYER` | 隐藏 bot 控制层，避免截图或页面读取被污染 |
| `SHOW_CONTROL_LAYER` | 恢复 bot 控制层 |
| `HIDE_FOR_TOOL_USE` | 临时隐藏停止入口等干扰元素 |
| `SHOW_AFTER_TOOL_USE` | 操作后恢复必要控件 |

### BAOverlayRenderer

渲染层参考离线原型，但需要产品化拆分：

- **Robot**：机器人头部、身体、状态灯、眼睛状态、天线和轻微呼吸动画。
- **Virtual hand**：使用现有虚拟鼠标作为 bot 的“手”，不要再设计复杂机械臂。
- **Bubble**：气泡锚定 bot 附近，靠近 viewport 边缘时自动翻转方向。
- **QuickPanel**：轻量输入框、3 到 4 个页面感知建议、展开完整助手入口。
- **MiniDock**：收起后的右下角或贴边入口。
- **StopControl**：沿用现有停止控制能力，但视觉上可与 bot 统一。

渲染约束：

- 所有资源本地化，不使用外部 CDN、外链字体或网络图片。
- UI 不遮挡页面核心区域，默认 `pointer-events: none`，只有可点击控件开启 `pointer-events: auto`。
- 遵守 `prefers-reduced-motion`，在低动效设置下关闭非必要动画。
- CSS class 和 DOM 结构属于渲染层内部细节，业务逻辑只通过状态和方法调用。

## 用户流程

### 流程 0：首次安装和登录

```mermaid
sequenceDiagram
  participant U as 用户
  participant A as 插件图标
  participant S as side panel
  participant B as background.js
  participant C as bot 悬浮层

  U->>A: 第一次点击插件
  A->>S: 打开现有 side panel
  S->>U: 展示登录入口
  U->>S: 完成登录
  S->>B: 保存登录状态
  B->>C: 当前页面可连接且已登录
  C->>U: 显示右下角收起 bot
```

入口约束：

- 未登录时，插件图标是主要入口，打开 side panel 完成登录。
- 登录流程继续由现有 side panel 承载，bot 机器人不重做登录界面。
- 登录成功后，如果当前 tab 是可连接页面，显示右下角收起 bot；如果当前 tab 不可连接，等待用户切到可连接页面后再显示。
- 已登录用户再次点击插件图标时，打开现有 side panel 作为完整助手入口。
- 已登录用户在可连接页面的日常入口是右下角 bot 机器人。

### 流程 1：已登录后的可连接页面入口

```mermaid
sequenceDiagram
  participant U as 用户
  participant C as bot 悬浮层
  participant B as background.js

  B->>C: 已登录且页面可连接
  C->>U: 显示收起 bot 入口
  U->>C: 点击 bot
  C->>B: bot:connectCurrentTab
  B->>B: 复用 1.0 连接链路
  B->>C: 连接成功
  C->>U: 展开快速任务面板
```

连接约束：

- `bot:connectCurrentTab` 只是新的入口消息，语义等价于用户在 1.0 中点击插件后连接当前页面。
- background 侧必须复用现有页面连接、tab/group/session 绑定、服务端注册和断线恢复逻辑。
- 用户手动打开的新 tab 不自动连接，即使 bot 入口常驻也不改变这个行为。
- 助手点击、跳转或新建页面导致的新 tab，继续沿用 1.0 已有的新 tab 接管和绑定规则。
- 2.0 不新增第二套 `bindings`、group context 或 pending navigation 状态。

### 流程 2：快速任务发起

```mermaid
sequenceDiagram
  participant U as 用户
  participant C as bot 快速面板
  participant B as background.js
  participant S as side panel / 会话

  U->>C: 输入任务或点击建议
  C->>B: ba:sendQuickTask
  B->>S: 复用现有会话/消息通道
  S-->>B: 任务开始
  B-->>C: SHOW_AGENT_INDICATORS / SET_AGENT_INTENT
  C->>U: bot 展示操作状态
```

第一阶段可以选择两种实现路径：

- 如果现有 side panel 会话必须先存在，则 bot 点击后创建或复用当前页面 group context，快速任务提交时由 background 转交给现有 side panel 适配逻辑。
- 如果当前缺少稳定的 side panel 外部发送入口，则第一阶段快速面板先提供输入与建议，并在提交时打开完整助手且带入任务草稿。后续再补齐网页内直接提交。

### 流程 3：bot 跟随虚拟鼠标

1. Agent 下发浏览器动作。
2. `background.js` 调用 `showIndicators()` 和 `setAgentIntent()`。
3. 1.0 执行动作前调用 `updateCursor(tabId, x, y)`。
4. bot 悬浮层以虚拟鼠标尖端为锚点移动。
5. bot 气泡在机器人附近展示“准备点击”“正在填写”等文案。
6. 动作结束后 bot 回到面板、停靠或收起状态。

### 流程 4：高风险确认

第一阶段不新增风险判断来源。若 1.0 已经产生确认请求，bot 只负责以角色化气泡展示确认。

确认气泡需要包含：

- 操作对象。
- 可能后果。
- “确认”和“取消”按钮。
- 与现有确认机制对接的回调。

如果 1.0 当前没有统一的确认消息，第一阶段任务应先补齐事件接口，再做 bot 样式。

## 消息协议

新增消息建议使用 `ba:*` 命名，避免和 `sidepanel:*`、`popup:*` 混淆。

### content script 到 background

```ts
type BAConnectCurrentTabMessage = {
  type: "bot:connectCurrentTab";
};

type BAOpenFullAssistantMessage = {
  type: "bot:openFullAssistant";
};

type BASendQuickTaskMessage = {
  type: "ba:sendQuickTask";
  text: string;
  source: "input" | "suggestion";
};

type BAGetPageContextMessage = {
  type: "ba:getPageContext";
};
```

`bot:connectCurrentTab` 不代表新的连接实现，只是把用户点击 bot 的动作转发给 1.0 既有连接链路。

### background 到 content script

```ts
type BAConnectionStateMessage = {
  type: "BOT_CONNECTION_STATE";
  connectable: boolean;
  connected: boolean;
  title?: string;
  url?: string;
  reason?: string;
};

type BASuggestionsMessage = {
  type: "BA_SUGGESTIONS";
  suggestions: string[];
};
```

现有 `UPDATE_PHANTOM_CURSOR`、`SET_AGENT_INTENT` 等消息不需要改名，适配层直接消费即可。

## 页面感知建议

第一阶段建议先采用轻量规则，降低模型和后端改动风险：

- 读取当前 tab 标题、URL 域名、页面可见标题、表单/按钮摘要。
- 根据页面类型返回 3 到 4 个业务化建议。
- 对开发协作页面保留开发者场景建议，如“总结这个 issue”“找出失败原因”“整理变更要点”。
- 如果无法判断页面类型，则使用通用建议，如“总结当前页面”“帮我找到下一步操作”“提取页面里的关键信息”。

后续可以把建议生成接入模型，但第一阶段不阻塞主流程。

## 与 side panel 的关系

2.0 不替换 side panel。完整助手仍由 `browser-extension/src/sidepanel/SidePanelApp.tsx` 及其适配层承载。

规则：

- 用户第一次安装后点击插件图标，打开 side panel 并完成登录。
- 未登录用户通过 side panel 登录，不通过网页内 bot 机器人登录。
- 登录成功后，bot 入口只在可连接页面显示。
- 已登录用户再次点击插件图标时，打开现有 side panel 作为完整助手入口。
- 点击 bot 默认只连接当前页面并展开轻量面板，不自动打开 side panel。
- 用户点击“展开完整助手”时，调用 `chrome.sidePanel.setOptions()` 和 `chrome.sidePanel.open()` 打开现有 side panel。
- side panel 的消息列表、历史加载、任务详情和长输出保持不变。
- bot 可以读取连接状态、当前任务状态和浏览器控制事件，但不直接改写 side panel 消息结构。

## 安全与隐私

- content script 不保存 access token，不直接访问后端鉴权接口。
- bot 快速面板提交任务时通过 background 转发，沿用现有授权和会话边界。
- 意图文案继续做敏感路径裁剪，避免展示本地绝对路径等不必要信息。
- 不在不可连接页面注入可操作 bot，避免用户误解。
- 页面截图和页面读取时必须支持隐藏 bot 控制层，避免把助手 UI 读进页面内容。
- 高风险操作必须经过现有确认机制，不允许 bot 渲染层自行绕过。

## 测试策略

### 单元与静态检查

- 为 bot 状态转换和消息适配添加轻量单元测试。
- 对新增或拆分的 JS/TS 文件执行语法检查。
- 若接入现有前端构建链路，执行 browser extension 构建检查。

### 手工验证

- 新安装或未登录状态下，点击插件图标打开 side panel 并展示登录入口。
- 登录成功后，当前页面可连接时右下角出现收起 bot。
- 登录成功但当前页面不可连接时，不展示可操作 bot 或展示不可用状态。
- 普通网页打开后，右下角出现收起 bot 入口。
- 点击 bot 后自动连接当前页面，连接成功后不默认打开 side panel。
- 快速任务面板展示输入框和 3 到 4 个页面感知建议。
- 点击“展开完整助手”后打开现有 side panel，消息列表保持原样。
- Agent 执行点击/输入/选择时，bot 跟随虚拟鼠标而不是用户真实鼠标。
- 意图气泡锚定 bot 附近，靠近边缘时自动翻转。
- 页面读取和截图时 bot 控制层可被隐藏。
- 不可连接页面不展示可操作 bot，或展示明确不可用状态。
- 用户点击停止后复用现有停止逻辑。

## 风险与对策

| 风险 | 对策 |
| --- | --- |
| 未登录时网页内 bot 入口和 side panel 登录流程冲突 | 未登录状态只通过插件图标打开 side panel 登录，bot 不承担登录 |
| 登录成功后在不可连接页面展示可操作入口 | 登录状态和页面可连接性同时满足才展示可操作 bot |
| bot 常驻后被误实现为自动连接所有页面 | 明确只有用户点击 bot 才触发当前页连接，用户手动新 tab 不自动连接 |
| 为 bot 新增第二套连接和 tab 绑定状态 | `bot:connectCurrentTab` 只调用 1.0 连接链路，继续使用现有 `bindings` 和 group context |
| 2.0 和 1.0 同时渲染两个鼠标或两个气泡 | 通过 bot 适配层接管现有 `visual-indicator.js` 渲染，避免并行数据源 |
| bot 遮挡网页按钮或干扰点击 | 默认 `pointer-events: none`，只给按钮和输入框开启交互 |
| 离线原型代码直接复制后难维护 | 只抽取机器人、面板、气泡和动画片段，整理为产品模块 |
| 快速任务提交链路和 side panel 会话耦合不清 | 第一阶段先明确打开完整助手兜底，直接提交作为独立任务验收 |
| 页面边缘导致气泡或 bot 出界 | 渲染层统一做 viewport clamp 和方向翻转 |
| 内容脚本污染页面读取/截图 | 沿用并扩展 `HIDE_CONTROL_LAYER` / `SHOW_CONTROL_LAYER` |
| 用户误以为 bot 操作真实鼠标 | 明确只跟随 1.0 虚拟鼠标，不监听用户鼠标移动 |

## 后续演进

- 将 bot 事件抽象为更统一的 browser-control projection，减少 content script 对消息类型的直接依赖。
- 支持站点级隐藏和设置页恢复。
- 支持更多主题、角色表情和可配置外观。
- 将页面感知建议升级为模型生成，并结合用户最近任务。
- 把高风险确认事件标准化，覆盖提交、删除、授权、发布、付款等场景。
