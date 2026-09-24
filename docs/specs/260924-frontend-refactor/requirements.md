# 需求文档

## 简介

对前端做一次大规模重构（#3057）。目标是让内置 Web、浏览器插件侧栏、`<blade-chat>`（Vue 与纯 HTML 客户的接入方式）和 React SDK 共用同一个会话运行时与同一套聊天 UI；在实测基线上减少请求；交互组件统一使用 Tailwind + shadcn/ui；删除死代码与重复实现。

名词：
- **内置 Web**：`web/apps/web`。
- **SDK**：`web/packages/agent-client`（框架无关）与 `web/packages/agent-react`（React UI）。
- **`<blade-chat>`**：`agent-react` 构建出的 IIFE 产物 `/sdk/blade-agent.js` 注册的 Custom Element，Shadow DOM 内渲染聊天 UI。
- **四条路径**：WebSocket 实时、REST 历史、断线重连、回放。
- **基线**：main `54693c4ed`；`<blade-chat>` 行为以 npm 2610.0.0 为准。

## 需求

### 需求 1 - `<blade-chat>` 接入方零改动

**用户故事：** 作为已用 `<blade-chat>` 嵌入聊天的客户，我想要服务器升级后不改任何代码就能继续使用，以便不承担升级成本。

#### 验收标准

1. 当页面以 `<script src="<前端地址>/sdk/blade-agent.js">` 加载脚本时，那么脚本应该注册 `blade-chat` 元素并在 window 上派发 `blade-agent:ready`，detail 为 `BladeAgent`。
2. 当 `blade-chat` 设置了 `base-url`、`session-id`、`model`、`theme` 属性时，那么组件应该分别按这些值连接后端、接续会话、选用模型、切换深浅主题；运行时修改这些属性时组件应该响应。
3. 当会话就绪时，那么元素应该派发 `blade-session-ready`（detail.session）；当组件新建会话时，那么元素应该派发 `blade-session-created`（detail.sessionId）。
4. 当调用 `BladeAgent.getChat(el)` 时，那么返回的对象应该提供 `sessionId`、`onCommand`、`attach`、`insertText`、`send`，行为与 2610.0.0 一致。
5. 当宿主在 `blade-chat` 元素上覆盖 `--primary` 等 CSS 变量时，那么 Shadow DOM 内的对应区块应该使用覆盖后的值；变量名与 HSL 三元组格式不变。
6. 当宿主使用 `blade-chat::part(<名称>)` 写样式时，那么 2610.0.0 已有的 part 名应该仍能选中语义等价的区块。
7. npm 包 `@blade-hq/agent-react` / `@blade-hq/agent-client` 的导出、内部 `blade-chat-*` 类名、iframe 形态 `connectEmbedded()` 不属于冻结契约，允许修改或删除。

### 需求 2 - 服务端接口只增不删

**用户故事：** 作为按 Swagger 直接调用 REST 的客户，我想要现有接口在重构期间保持可用，以便我的集成不受影响。

#### 验收标准

1. 当本 BIG 任何子项改动后端时，那么现有 REST 接口与 socket 事件的路径、字段与语义应该保持，只允许新增接口或字段。
2. 当新增接口时，那么该接口应该出现在 Swagger 中。

### 需求 3 - 四条路径结果一致

**用户故事：** 作为使用者，我想要实时看到的对话与刷新后、断线恢复后、回放时看到的一致，以便不出现消息丢失、重复或状态错乱。

#### 验收标准

1. 当同一组会话事件分别经四条路径进入前端时，那么最终的消息语义结果应该一致；实时路径只允许 token 到达粒度不同。
2. 当提问卡片已作答时，那么任何路径下都不应再显示为可作答。
3. 当运行中断线并恢复时，那么消息不丢不重，队列状态正确。

### 需求 4 - 视觉

**用户故事：** 作为内置 Web 用户，我想要重构后界面不变；作为 `<blade-chat>` 客户，我接受默认外观统一为产品外观。

#### 验收标准

1. 当内置 Web 任一页面完成重构时，那么其截图与基线对比应该无非预期差异（浅色、深色、390px 宽）。
2. 当 `<blade-chat>` 使用默认主题时，那么它应该呈现与内置 Web 相同的配色与字号基准；主题 token 只有一份源文件，结构支持以后新增主题。

### 需求 5 - 单一实现

**用户故事：** 作为前端维护者，我想要每项能力只实现一次，以便改一处不漏另一处。

#### 验收标准

1. 当子项 3 完成时，那么会话实时状态、历史分页、回放、队列应该只由 `agent-client` 的 `SessionHub` / `AgentSession` 实现；`event-bridge` 不再监听会话事件。
2. 当子项 4 完成时，那么 `apps/web/src/agent/components/chat/` 不应再有与 `agent-react` 同职责的组件；插件侧栏应该直接依赖 `agent-react`，不再通过别名编译 `apps/web/src`。
3. 当子项 2 完成时，那么 shadcn 组件只存在于 `web/packages/ui`，主题 token 只存在一份源文件。

### 需求 6 - 请求

**用户故事：** 作为运维者，我想要前端少发请求，以便降低后端（尤其 Python event loop）负载。

#### 验收标准

1. 当任一子项合并时，那么四个基线场景（冷启动、打开空闲会话、切换会话、运行中 60 秒）中涉及领域的请求数不应上升，PR 应附对比表。
2. 当已有 socket 推送能保证数据新鲜时，那么前端不应再为同一数据轮询。
3. 当 `/chat` 与 `/chat/:id` 之间切换时，那么侧栏不应重新挂载或重拉已缓存的列表。

### 需求 7 - Vue 接入

**用户故事：** 作为用 Vue 开发的客户，我想要在 Vue 里自然地嵌入并定制聊天，以便不用学 React。

#### 验收标准

1. 当客户使用 `@blade-hq/agent-vue` 的 `<BladeChat>` 组件时，那么 props 应该映射到 `blade-chat` 属性、emits 映射两个事件，并能取得会话对象。
2. 当客户使用 `useAgentSession` composable 时，那么会话状态变化应该驱动 Vue 响应式更新，作用域销毁时自动取消订阅。
3. 当客户为某个区块提供挂载式渲染器时，那么 SDK 应该为该区块提供 DOM 节点与数据，由客户挂载自己的 Vue 组件。

### 需求 8 - 交互组件与死代码

**用户故事：** 作为前端维护者，我想要交互组件用 shadcn 统一实现、无人使用的代码被删除，以便减少交互 bug 与维护面。

#### 验收标准

1. 当某领域页面完成重构时，那么该领域不应再有手写弹层、下拉、菜单、Tabs、开关，也不应再有原生 `alert` / `confirm` / `prompt` / `<select>`。
2. 当子项 2 完成时，那么已确认无人使用的页面、路由、布局与孤儿文件应该被删除，应用内不再有指向它们的入口。
3. 当已有 Solution 声明了被删除的布局类型 `blade-coa` / `chat-preview` / `chat-only` 时，那么系统应该回落到 `default` 布局并记录警告日志，不应报错。
