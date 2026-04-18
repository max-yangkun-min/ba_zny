# 嵌入式智能体双向通信协议（Embed Bridge）— 需求文档

## 简介

本项目的 Web 前端会被客户产品（例如地图 SaaS）以 iframe 形式嵌入，承担"对话式智能体"角色。客户页面与智能体之间需要结构化交互：

- **Inbound（宿主 → 智能体）**：客户在其业务界面上操作（如在地图画圈），把选中上下文作为"对话附件"塞进智能体。
- **Outbound（智能体 → 宿主）**：智能体根据对话推断出业务意图，下发指令让客户页面执行（如"高亮这些城市"）。

我们是 SDK 提供方，只定义 **postMessage 协议标准** 与 **最小示例**。客户页面由第三方开发。

现状：
- Inbound 侧已有 `__resourceBridge` 协议（`addContext` / `appendInput` / `sendMessage`），但只在本项目内嵌 `ResourceIframe`（`_meta.ui` 渲染的工具可视化小框）里被识别，**没有**在本项目"被"嵌入时把监听挂到 `window` 上。
- Outbound 侧尚未存在。

## 关键决策

- **D-01 协议命名空间**：新增 `_meta.bridge` 作为桥通道的独立命名空间，与 `_meta.ui` 并列；tool 返回值里 `_meta.bridge` 载荷形如 `{ action: string, payload: any }`。设计上同名承载双向语义（outbound 从此字段流出；inbound 由客户端通过同构消息送入）。
- **D-02 outbound action 开放**：**agent → host 方向**，`action` 为自由字符串，`payload` 为任意 JSON。由 Skill 作者与客户在业务层约定（如 `map.highlight`）。本项目不做 action 枚举、不做 schema 校验，只保证传输完整。理由：消费方是客户代码，我们无法预知其业务动作空间。
- **D-02b inbound action 白名单**：**host → agent 方向**，`action` 必须落在我方枚举 `addContext` / `appendInput` / `sendMessage` 中，未登记的 action 静默忽略。理由：消费方是本项目前端，每个 action 需映射到具体的内部动作；开放会引入宿主页注入风险且无法处理。宿主若要让智能体"做新事"，应通过对话让智能体自行产出 outbound 指令，而非扩展此枚举。
- **D-03 触发条件**：Web 运行时只要检测到 `window.parent !== window`（处于 iframe 内）即开启 outbound 转发；不再依赖 URL 参数或页面路径。外层没有 parent 或 parent 未监听时 postMessage 静默失败，不报错。
- **D-04 转发后本地不渲染**：被标记为 `_meta.bridge` 的工具返回值 payload，本项目前端完全不渲染（不进 chat blocks、不做 side effect artifact）。这与 `_meta.ui` 的"在本项目内渲染 iframe"形成互补。
- **D-05 剔除点**：`_meta.bridge` 必须在持久化前从 tool message content 中剥离，避免再次喂给 LLM 造成上下文污染与费用浪费——与 `_meta.ui` 的 sanitize 策略对齐。
- **D-06 targetOrigin**：MVP 阶段 `postMessage` 使用 `"*"`，与现有 `ResourceIframe` 对内发送保持一致。后续再考虑从 URL 参数接收 `parent_origin` 白名单。
- **D-07 双向消息同构**：Inbound（parent→本项目）的消息结构与 outbound 保持同构（都带 `__bladeBridge: true` 标记与 `{ action, payload }`），让客户端只学一套协议。现有 `__resourceBridge` 协议保留兼容但不再演进，文档中只推荐新协议。
- **D-08 对外交付物**：只交付「协议文档 + 单文件 HTML demo」，不打包 npm SDK。Demo 能在浏览器直接双击打开，演示「画圈送上下文 + 接收 highlight 指令」的最小闭环。
- **D-09 不动 core**：桥逻辑完全在 host 层提取、web 层转发，core/runtime 不感知 `_meta.bridge`。

## 需求

### 需求 1 — 后端剥离并透传 bridge 载荷

**用户故事：** 作为 Skill 作者，我想在工具返回值里塞 `_meta.bridge`，让前端把它转交给宿主页面，而不污染对话历史。

#### 验收标准

1. 当工具返回的 JSON 顶层或 `_meta` 下包含 `bridge` 字段时，host 层应在持久化前将其从 tool message content 中剥离。
2. 剥离后的 bridge 载荷应作为独立 history entry 持久化，并通过事件流投影到前端。
3. 当 LLM 从历史回放该 tool message 时，应读不到任何 `_meta.bridge` 残留。
4. 当 tool 返回值里 `_meta.bridge` 不符合 `{action, payload}` 结构时，系统应忽略该载荷而不中断 agent loop。

### 需求 2 — 前端在 iframe 内转发给 parent

**用户故事：** 作为被嵌入产品（地图页）的开发者，我想通过 `window.addEventListener("message", ...)` 收到智能体下发的结构化指令。

#### 验收标准

1. 当 Web 运行时检测到 `window.parent !== window` 时，它应对每条到达的 bridge 载荷调用 `window.parent.postMessage(msg, "*")`。
2. 当 `window.parent === window`（独立开页）时，Web 运行时不应尝试 postMessage。
3. 当 parent 未监听该消息时，postMessage 不应抛出异常或打断对话流。
4. 被转发的 bridge 载荷应同时从本地 chat 渲染与 preview side effect 中排除。

### 需求 3 — 宿主页面反向送入上下文

**用户故事：** 作为宿主产品开发者，我想在用户画圈后把"选中的城市"作为附件塞进智能体对话。

#### 验收标准

1. 当宿主页面向 iframe 内的本项目 `postMessage({__bladeBridge: true, action, payload})` 时，本项目应识别该消息。
2. 本项目应根据 action 映射到内部语义（至少覆盖：附加上下文、追加输入、直接发送）。
3. 本项目应复用现有 `__resourceBridge` 的下游处理逻辑（`addContext` / `appendInput` / `sendMessage`），不新建下游分支。
4. 当 action 不在白名单内时，本项目应静默忽略该消息，不抛异常、不记录警告弹窗（可打 debug 日志）。

### 需求 4 — 对外协议文档与示例

**用户故事：** 作为客户前端工程师，我想通过一份文档 + 一个可运行 demo 快速集成。

#### 验收标准

1. 交付 `docs/embed-bridge-protocol.md`，覆盖消息方向、字段、触发时机、targetOrigin 建议、兼容性说明。
2. 交付单文件 HTML demo，双击即可打开，演示"画一个假圈 → 送上下文 → 接收 highlight 指令 → 在页面上用 alert 或 DOM 高亮反馈"。
3. 文档明确标注 action 为开放式，由业务双方约定，并给出命名空间建议（如 `map.highlight`）。
