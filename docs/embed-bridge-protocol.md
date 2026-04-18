# 嵌入式桥接协议

## 简介

当 Blade Agent Web 前端以 `iframe` 形式嵌入宿主页面时，双方通过 `window.postMessage()` 交换结构化消息。

- 宿主页面 -> 智能体：送入业务上下文、追加输入、直接发送消息
- 智能体 -> 宿主页面：下发业务动作，由宿主页面自行解释和执行

当前协议为 fire-and-forget 事件模型，不提供请求应答语义。

## 消息信封

推荐协议信封：

```json
{
  "__bladeBridge": true,
  "direction": "agent-to-host",
  "action": "map.highlight",
  "payload": {
    "cityIds": ["hangzhou", "ningbo"]
  },
  "meta": {
    "sessionId": "sess_xxx",
    "toolCallId": "call_xxx",
    "timestamp": 1776399365000
  }
}
```

字段说明：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `__bladeBridge` | `true` | 是 | 协议标记，用于 `message` 监听器识别 |
| `direction` | `"agent-to-host"` \| `"host-to-agent"` | 是 | 消息方向，主要用于调试与日志 |
| `action` | `string` | 是 | 业务动作名 |
| `payload` | `unknown` | 否 | 动作载荷，建议保持 JSON 可序列化 |
| `meta.sessionId` | `string` | 否 | 当前会话 ID |
| `meta.toolCallId` | `string` | 否 | 产生该动作的工具调用 ID |
| `meta.timestamp` | `number` | 否 | 前端转发时间戳，毫秒 |

兼容协议：

- 历史内嵌资源场景仍兼容 `__resourceBridge`
- 新接入统一推荐使用 `__bladeBridge`

## 双向约束

| 方向 | `direction` | `action` 约束 | 处理方式 |
| --- | --- | --- | --- |
| 智能体 -> 宿主 | `agent-to-host` | 开放字符串，由业务双方约定 | 前端原样转发给宿主 |
| 宿主 -> 智能体 | `host-to-agent` | 仅白名单：`addContext` / `appendInput` / `sendMessage` | 前端白名单校验后分发 |

这种不对称设计是刻意的：

- outbound 的消费方是客户代码，动作空间无法预枚举
- inbound 的消费方是 Blade Agent Web，自身只实现了有限动作，因此必须白名单收敛

白名单之外的 inbound `action` 会被静默忽略。

## 触发时机

### 宿主 -> 智能体

宿主页面在任意业务交互后都可以向 iframe 发送消息，例如：

- 地图圈选完成后发送 `addContext`
- 点击快捷按钮后发送 `appendInput`
- 用户确认后发送 `sendMessage`

### 智能体 -> 宿主

当工具返回值中包含 `_meta.bridge = { action, payload }` 时：

1. host 层会剥离 `_meta.bridge`
2. 剥离结果以 `tool_bridge` block 进入前端 projection
3. Web 前端检测到自己处于 iframe 中时，调用 `window.parent.postMessage(...)`

`tool_bridge` block 不会在聊天区渲染，也不会进入 preview artifact 通道。

## `targetOrigin="*"` 说明

当前版本统一使用：

```ts
window.parent.postMessage(envelope, "*")
```

这样做的原因：

- 与现有内嵌资源桥接实现保持一致
- 宿主页来源在 MVP 阶段不固定
- 降低客户接入成本

集成建议：

- 生产环境由宿主页面自行校验 `event.origin`
- 若需要更严格的来源控制，可在宿主层自行包装一层 origin 白名单

## Inbound 白名单动作

### `addContext`

把结构化上下文作为对话附件加入当前会话。

```json
{
  "__bladeBridge": true,
  "direction": "host-to-agent",
  "action": "addContext",
  "payload": {
    "label": "地图选区",
    "content": "选中城市：杭州、宁波"
  }
}
```

### `appendInput`

向当前输入框追加文本，不自动发送。

```json
{
  "__bladeBridge": true,
  "direction": "host-to-agent",
  "action": "appendInput",
  "payload": {
    "text": "请分析这些城市的市场潜力"
  }
}
```

### `sendMessage`

触发当前输入发送。该动作不依赖 `payload`。

```json
{
  "__bladeBridge": true,
  "direction": "host-to-agent",
  "action": "sendMessage"
}
```

### `installSkill`

把合作伙伴预先准备好的 Skill 文件直接安装到当前会话，适用于两类嵌入关系：

- 宿主页面嵌入 Blade Agent iframe，由宿主页面发给 Blade Agent
- Blade Agent 页面内嵌第三方 iframe，由第三方 iframe 发给 Blade Agent 父页面

两种路径都走同一条 `window.postMessage()` 监听链路，消息信封保持一致：

```json
{
  "__bladeBridge": true,
  "direction": "host-to-agent",
  "action": "installSkill",
  "payload": {
    "name": "partner-demo____map-helper",
    "files": [
      {
        "path": "SKILL.md",
        "content": "---\nname: partner-demo____map-helper\n..."
      },
      {
        "path": "tools.py",
        "content": "from langchain_core.tools import tool\n..."
      }
    ]
  }
}
```

载荷约束：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `payload.name` | `string` | 是 | Skill 名称，必须匹配 `^[a-z0-9-]+____[a-z0-9-]+$`，建议使用 `机构____技能` 结构 |
| `payload.files` | `Array<{ path, content }>` | 是 | 至少 1 个文件，且必须包含 `path === "SKILL.md"` |
| `payload.files[].path` | `string` | 是 | Skill 目录内的相对路径，例如 `SKILL.md`、`tools.py`、`docs/intro.md` |
| `payload.files[].content` | `string` | 是 | 文件文本内容 |

信封约束（高于其他入站动作）：

- **只接受规范 `__bladeBridge` 信封**，legacy `__resourceBridge` 会被直接拒绝
- **必须显式带 `direction: "host-to-agent"`**

这两条合在一起把 `installSkill` 限制在合作伙伴主动发起的可信链路上。其他入站动作（`addContext` / `appendInput` / `sendMessage`）不受此额外约束影响。

行为约束：

- 安装目标为当前会话的 `.agent/skills/{name}/`
- **原子写入**：先把文件写到同盘 staging 目录 `.{name}.incoming.{pid}/`，全部成功后再一次性 `os.rename` 替换旧目录；任何中途失败都会清理 staging，**既有 skill 保持完整**
- 同一次请求内的路径冲突（比如同时传 `a` 和 `a/b.txt`，或同一 `path` 出现两次）会返回 `422`，旧 skill 不受影响
- 安装成功后，会话历史会记录一条 `tool_bridge` block，说明此处安装了哪个 Skill，流式查看和历史回放都能看到这条痕迹

如果前端载荷校验失败，或后端返回 `422`，当前消息会被静默忽略，不会打断用户正在进行的对话。

## Outbound 动作命名建议

推荐使用业务命名空间，避免通用词冲突：

- `map.highlight`
- `map.focusRegion`
- `crm.openRecord`
- `contract.compareVersions`

`payload` 由双方自行约定，Blade Agent Web 不做 schema 校验。

## 最小集成示例

宿主页面发送上下文：

```html
<script>
  const iframe = document.getElementById("blade-agent-frame")

  function sendSelectedCities(cities) {
    iframe.contentWindow.postMessage(
      {
        __bladeBridge: true,
        direction: "host-to-agent",
        action: "addContext",
        payload: {
          label: "地图选区",
          content: `选中城市：${cities.join("、")}`,
        },
      },
      "*",
    )
  }
<\/script>
```

宿主页面接收智能体动作：

```html
<script>
  window.addEventListener("message", (event) => {
    const data = event.data
    if (!data || data.__bladeBridge !== true || data.direction !== "agent-to-host") {
      return
    }

    if (data.action === "map.highlight") {
      highlightCities(data.payload.cityIds || [])
    }
  })
<\/script>
```

## Demo

可直接参考：

- 协议文档：`docs/embed-bridge-protocol.md`
- 可运行示例：`examples/embed-host-demo.html`
