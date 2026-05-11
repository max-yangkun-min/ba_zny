# 需求文档：工具结果可视化增强（`_meta.ui` 协议复活）

## 简介

历史上曾有 `_meta.ui.resourceUri` / `_meta.ui.resourceHTML` 协议用于增强工具返回结果的可视化展示，在 2026-04-12 的反思（`docs/specs/260412-ui-enhancements/reflection.md`）中因 scope creep、会话串线（R-01）与自动 sendMessage 越权（R-02）被整体回滚，仅保留纯 URL 预览（`docs/specs/260415-resource-uri-preview`）。

本次重新引入"工具声明富 UI + 可控渲染位置 + postMessage 桥接"能力，但遵循反思结论：独立状态归属、强制 session 隔离、sendMessage 需用户激活。

## 关键决策

- **D-01** 渲染位置由工具通过 `_meta.ui.target` 声明，取值 `'inline' | 'preview'`，默认 `'preview'`（与现有 resourceUri 行为一致）。
- **D-02** postMessage bridge 仅支持三个 action：`addContext`、`appendInput`、`sendMessage`。
- **D-03** `sendMessage` 必须满足 `navigator.userActivation.isActive === true`，否则静默忽略；streaming 期间同样忽略。
- **D-04** iframe 派发时携带 `sessionId`，与当前活跃会话不一致则丢弃消息，防止跨会话串线。
- **D-05** Bridge 临时状态（pendingContexts、draftAppends）放入**独立的 `ui-bridge-store`**，不污染 `session-store`。
- **D-06** inline 渲染时，高度由 `_meta.ui.height`（数字，单位 px）声明，默认 240。preview 面板自行布局。
- **D-07** 现有 `resourceUri` 在 preview 面板自动打开 + ToolCallBlock 手动预览按钮的行为**完全保留**，本次只做叠加式扩展。
- **D-08** 不纳入"控制主输入框发送按钮"的能力（禁用/启用/改文案）。首版聚焦三个核心动作。
- **D-09** `_meta.ui` 整体可选；工具不声明时，渲染路径与今天完全一致，零回归。

## `_meta.ui` 协议字段

| 字段 | 类型 | 是否可选 | 默认值 | 说明 |
|---|---|---|---|---|
| `_meta.ui` | `object` | **可选** | — | 不声明时走现有默认渲染 |
| `_meta.ui.resourceUri` | `string` (URL) | 可选 | — | 与 `resourceHTML` 互斥；至少声明其一 |
| `_meta.ui.resourceHTML` | `string` (HTML) | 可选 | — | 与 `resourceUri` 互斥；至少声明其一 |
| `_meta.ui.target` | `'inline' \| 'preview'` | 可选 | `'preview'` | 渲染位置 |
| `_meta.ui.height` | `number` (px) | 可选 | `240` | 仅对 `target: 'inline'` 生效 |
| `_meta.ui.title` | `string` | 可选 | 工具名 | preview tab / inline 卡片标题 |

约束：`resourceUri` 与 `resourceHTML` 同时声明时以 `resourceHTML` 为准；两者都缺失时忽略 `_meta.ui` 其余字段。

## postMessage Bridge 协议

消息形状：`{ __resourceBridge: true, action: string, payload: object }`

| action | payload 字段 | 是否可选 | 行为 / 校验 |
|---|---|---|---|
| `addContext` | `content: string` | 必填 | 非空字符串；为空则丢弃 |
|  | `label: string` | 必填 | 非空字符串；为空则丢弃。显示在 pill 上 |
| `appendInput` | `text: string` | 必填 | 追加到当前输入框末尾；为空则丢弃 |
| `sendMessage` | — | — | 需用户激活；streaming 时忽略 |
| `resize` | `height: number` | 必填 | 仅 `target='inline'` 时生效；正整数，host 端钳制到 [80, 1600] px，超出范围裁剪；非数字或非正值静默丢弃 |

消息来源共同校验（不通过全部丢弃）：
- `event.source === iframe.contentWindow`
- iframe 绑定的 `sessionId === 当前 activeSessionId`
- `action` 在白名单 `{addContext, appendInput, sendMessage, resize}` 内

## 需求

### 需求 1 — 工具声明富 UI 渲染

**用户故事：** 作为工具开发者，我想让工具返回结果时携带 HTML 或 URL 资源，以便终端用户在对话内或右侧预览面板看到更丰富的可视化。

#### 验收标准

1. 当工具返回 `_meta.ui.resourceUri` 时，前端应按 `target` 字段决定是内联 iframe 还是右侧 preview 面板展开。
2. 当工具返回 `_meta.ui.resourceHTML` 时，前端应使用 iframe `srcDoc` 渲染该 HTML，不加载外部 URL。
3. 当 `_meta.ui` 未声明或 `resourceUri`/`resourceHTML` 均缺失时，ToolCallBlock 应走现有默认渲染路径，**不得出现任何可视变化或报错**。
4. 当 `target` 未声明时，前端应默认走 `preview` 行为。
5. 当 `target='inline'` 且未声明 `height` 时，inline iframe 高度应为 240px。

### 需求 2 — iframe postMessage 交互桥接

**用户故事：** 作为工具开发者，我想在返回的 HTML 中嵌入按钮/表单，让用户点击后把选项回填到主输入框或触发发送，以便引导用户完成多步操作。

#### 验收标准

1. 当 iframe 发送 `addContext` 消息且 `payload.content` 和 `payload.label` 均为非空字符串时，前端应在主输入框上方增加一枚 pill（显示 label），发送消息时把该 context 合并到最终 message 中；任一字段缺失或为空则静默丢弃。
2. 当 iframe 发送 `appendInput` 消息时，前端应把 `payload.text` 追加到当前输入框 draft 末尾。
3. 当 iframe 发送 `sendMessage` 消息且 `navigator.userActivation.isActive === true` 时，前端应用当前输入框内容（含已合并的 contexts）提交发送；`isActive === false` 时静默忽略。
4. 当前端处于 streaming 状态时，`sendMessage` 应被忽略。
5. 当 iframe 发送非白名单 action 或 `event.source` 不匹配时，前端应静默丢弃消息。
6. 当 iframe 绑定的 sessionId 与当前活跃 sessionId 不一致时（例如切换会话后旧 iframe 仍在），前端应静默丢弃所有 bridge 消息。
7. 当 iframe 发送 `resize` 消息且 `target='inline'` 时，前端应将 iframe 的 height 实时贴合上报值（钳制到 [80, 1600] px）；`target='preview'` 时静默忽略；payload 非数字或非正值时静默丢弃；切换 `resourceHTML`/`resourceUri` 时该自报高度应被重置回 `ui.height`。

### 需求 3 — 渲染位置可控

**用户故事：** 作为工具开发者，我想控制结果渲染在对话卡片内还是右侧预览面板，以便小尺寸卡片型结果内联展示，大尺寸应用型结果放在 preview。

#### 验收标准

1. 当 `target='inline'` 时，iframe 应嵌在 ToolCallBlock 内部。
2. 当 `target='preview'` 时，socket.ts 副作用应自动推送 artifact 到 preview 面板；若 preview 不可见则提供"预览"按钮让用户手动打开。
3. 当同一 tool call 产生多个 artifact 推送时，应按 tool call id 去重，不重复打开。
4. 切换会话时，preview 面板中由旧会话工具推出的 artifact 应被清理或隐藏。

### 需求 4 — 桥接状态隔离

**用户故事：** 作为开发者，我希望 bridge 临时状态不污染 session store，以便降低 store 复杂度、避免跨页面副作用。

#### 验收标准

1. `pendingContexts` 和 `draftAppends` 相关状态应放在独立的 `ui-bridge-store`，不出现在 `session-store` 中。
2. 切换会话时，`ui-bridge-store` 中当前 session 的临时状态应被清理。
3. `session-store` 的公共 API 不得新增任何与 bridge 相关的字段或方法。

### 需求 5 — 安全边界

**用户故事：** 作为平台维护者，我希望 iframe 不能在用户无感知时代为发送消息或串扰其他会话，以便守住基本安全红线。

#### 验收标准

1. iframe sandbox 必须为 `allow-scripts`，不得含 `allow-same-origin`。
2. `sendMessage` 必须通过 `navigator.userActivation.isActive` 检查。
3. 所有 postMessage 派发必须先通过 `event.source` 校验和 sessionId 校验。
4. 非白名单 action 必须静默丢弃，不得抛出错误打断用户。
