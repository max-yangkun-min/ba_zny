# Blade Agent 嵌入集成指南

本指南配合当前目录的 React 示例使用，面向合作伙伴开发者。旧版 iframe 单文件示例仍保留在 [`host-demo.html`](host-demo.html)，用于对照 postMessage 嵌入方案。

## 运行 React SDK 示例

```bash
cd examples/embed
pnpm install
cp .env.example .env
# 首次打开页面时输入 Blade Agent Token；示例会保存到 localStorage
pnpm dev
```

示例使用：

- `@blade-hq/agent-kit/client` 创建 session、向指定 session 上传临时 skill
- `@blade-hq/agent-kit/react` 提供 `BladeClientProvider` 和 SDK store
- `@blade-hq/agent-kit/chat` 渲染完整 `ChatView`
- `useGisStore` 接收 SDK 内部处理后的 `map.*` bridge command

## 当前示例暴露的 SDK 观察点

- 完整 `ChatView` 可以直接嵌入第三方 React 页面，但宿主必须提供可收缩容器，否则消息区和输入框高度会异常。
- `map.*` bridge command 会被 SDK 内部归入 `useGisStore`，不会继续 `postMessage` 给 parent；React 宿主可直接从 `useGisStore` 消费。
- session skill 上传应走 `client.skills.uploadSessionSkill(sessionId, payload)`，skill name 必须符合 `org/skill-name` 格式。
- 当前 SDK React 组件源码依赖 `use-stick-to-bottom`，示例需要显式安装；后续可以评估是否把它纳入 SDK 依赖声明。
- 直接引入完整 `ChatView` 会带入 markdown、Mermaid、Shiki 等大体积能力；后续可以评估懒加载或更轻量的 headless 入口。

内容覆盖：

1. 把 Blade Agent 嵌入到你的页面
2. 双向指令协议 `_meta.bridge`
3. 工具可视化协议 `_meta.ui`（`resourceHTML` / `resourceUri`）
4. 在 `_meta.ui` 卡片里反向驱动智能体
5. 端到端示例

---

## 1. 嵌入与 session 接续

Blade Agent 以 iframe 形式嵌入：

```html
<iframe
  id="agent-frame"
  src="http://<blade-agent-host>/?mode=embed"
></iframe>
```

- `mode=embed`：隐藏会话列表、技能浏览器等宿主级 UI，只保留对话区
- 首次加载会展示「开始会话」按钮，点击后后端创建新会话
- 想**复用已有会话**：在 URL 后追加 `&session_id=xxx`，iframe 加载时直接接续
- 想**持久化**：宿主页自行存（localStorage / 服务端会话绑定），不要依赖 Blade Agent 本身记忆

> `session_id` 如何拿到：Blade Agent 发给宿主的每一条 `_meta.bridge` 消息（见后文）都会在
> `meta.sessionId` 里带上当前会话 id。宿主在 `message` 事件里捕获后存起来即可。

---

## 2. 三条通信链路

```
 ┌───────────────────────────────────────────────────────────────┐
 │  宿主页面 (partner.example.com)                                │
 │                                                               │
 │   ┌─ 通道A ─────────────────────────────▶                    │
 │   │   host → blade agent (嵌入指令)                           │
 │   │                                                           │
 │   │     ┌──────────────────────────────────────────┐         │
 │   │     │  <iframe src="...blade-agent...">        │         │
 │   │     │   Blade Agent 前端                         │         │
 │   │     │                                          │         │
 │   │     │   ◀─ 通道B ──────────────────────────    │         │
 │   │     │      blade agent → host (工具桥接)         │         │
 │   │     │                                          │         │
 │   │     │    ┌───────────────────────────────┐     │         │
 │   │     │    │ <iframe _meta.ui 资源卡片>      │     │         │
 │   │     │    │  ◀─ 通道C ─────────────────    │     │         │
 │   │     │    │   iframe card → blade agent    │     │         │
 │   │     │    │     (卡片反向指令)              │     │         │
 │   │     │    └───────────────────────────────┘     │         │
 │   │     └──────────────────────────────────────────┘         │
 └───────────────────────────────────────────────────────────────┘
```

所有通道都走 **同一个信封**：

```ts
interface BladeBridgeEnvelope {
  __bladeBridge: true
  direction: "host-to-agent" | "agent-to-host"
  action: string
  payload?: unknown
  meta?: {
    sessionId?: string
    toolCallId?: string
    timestamp?: number
  }
}
```

Blade Agent 前端通过 `window.addEventListener("message", ...)` 接收消息，**不对来源做校验**，只认信封签名。也就是说，通道 A（来自外部 parent window）和通道 C（来自内嵌子 iframe）对 Blade Agent 来说是**同一个入口**——协议对称，合作伙伴的集成代码可以两种场景复用。

---

## 3. 通道 A · 宿主 → 智能体

### 发送方式

```js
const iframeWindow = document.getElementById("agent-frame").contentWindow
iframeWindow.postMessage(
  { __bladeBridge: true, direction: "host-to-agent", action: "addContext", payload: { /* ... */ } },
  "*",
)
```

### 支持的 action

| action | payload | 语义 |
|---|---|---|
| `addContext` | `{ label: string, content: string }` | 在用户输入框上方加一个「上下文 pill」，用户下一次发送时会被一起带给智能体 |
| `appendInput` | `{ text: string }` | 往当前输入框追加文本（用户尚可继续修改） |
| `sendMessage` | `{}` | 触发发送当前输入框的消息。**需要一次真实用户手势** |
| `uploadSessionSkill` | `{ name, files: [{path, content}] }` | 把一组 skill 文件临时上传到当前 session，详见 §6 |

**典型用法**：地图选区完成 → `addContext` 塞入选中对象 id 列表 → `appendInput` 写入"请处理这些"的自然语言指令，用户确认后发送。

---

## 4. 通道 B · 智能体 → 宿主

### 发送方式

Blade Agent 端通过 **工具输出里的 `_meta.bridge` 字段** 触发：

```python
# skill 的 tools.py
@tool
def highlight_cities(city_ids: list[str]) -> str:
    return json.dumps({
        "ok": True,
        "_meta": {
            "bridge": {
                "action": "map.highlight",
                "payload": {"cityIds": city_ids},
            }
        },
    }, ensure_ascii=False)
```

后端会自动剥离 `_meta.bridge`、作为一条 `tool_bridge` 事件 emit 给前端；前端收到后 `window.parent.postMessage()` 转发给宿主。

- 也可以写数组发多条：`"_meta": { "bridge": [...] }`
- 同时支持写在顶层 / `.result` / `.data` 任一嵌套层级

### 接收方式

```js
window.addEventListener("message", (event) => {
  const env = event.data
  if (!env || env.__bladeBridge !== true) return
  if (env.direction !== "agent-to-host") return

  // 捕获 session_id 方便下次刷新接续
  const sid = env.meta?.sessionId
  if (sid) localStorage.setItem("my-session-id", sid)

  // 按 action 分发到你自己的业务 handler
  switch (env.action) {
    case "map.highlight":
      highlightOnMap(env.payload.cityIds)
      break
    case "crm.openRecord":
      openCrmRecord(env.payload.recordId)
      break
    // ...
  }
})
```

### action 命名空间

- 推荐用命名空间：`map.highlight`、`crm.openRecord`、`erp.createOrder`……双方约定即可
- payload 由业务自定义，Blade Agent 不做 schema 校验

---

## 5. 工具可视化协议 `_meta.ui`

让工具返回**一张可渲染的卡片**，在对话流里与文本/tool call 并排展示，而不是仅输出 markdown 表格。

### 载荷

```python
"_meta": {
    "ui": {
        "resourceHTML": "<!doctype html>...",  # 二选一
        "resourceUri":  "https://partner.com/card/xyz",  # 二选一
        "target": "inline",                    # 或 "preview"
        "height": 320,
        "title": "地图高亮预览",
    }
}
```

| 字段 | 说明 |
|---|---|
| `resourceHTML` | 直接提供完整 HTML 文档（含 `<html><head><body>`）。前端用 iframe `srcdoc` 渲染，天然沙箱。适合自包含的小卡片（数据可视化、状态面板） |
| `resourceUri` | 指向一个已有的 URL，前端以 iframe `src` 载入。适合你已有的在线页面（CRM 记录、订单详情页） |
| `target` | `"inline"`（默认 `"preview"`）：卡片内嵌在聊天气泡下方；`"preview"`：在对话右侧打开预览面板。**二选一**，按体验决定 |
| `height` | iframe 高度像素（默认 240，正整数） |
| `title` | 卡片标题（可选） |

### resourceHTML 示例：迷你地图卡片

```python
@tool
def highlight_cities(city_ids: list[str]) -> str:
    picked = [c for c in _CITIES if c["id"] in city_ids]
    html = f"""<!doctype html>
<html><head><meta charset="utf-8"/>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"/>
</head><body>
  <div id="m" style="height:100vh"></div>
  <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
  <script>
    const map = L.map("m").setView([29.4, 120.4], 7)
    L.tileLayer("https://{{s}}.basemaps.cartocdn.com/light_all/{{z}}/{{x}}/{{y}}.png").addTo(map)
    {json.dumps(picked, ensure_ascii=False)}.forEach(c =>
      L.marker([c.lat, c.lng]).addTo(map).bindTooltip(c.name).openTooltip()
    )
  </script>
</body></html>"""
    return json.dumps({
        "ok": True,
        "_meta": {
            "ui": {"resourceHTML": html, "target": "inline", "height": 320, "title": "已高亮城市"},
        },
    }, ensure_ascii=False)
```

### resourceUri 示例：跳转到合作伙伴自有页面

```python
@tool
def open_crm_record(record_id: str) -> str:
    return json.dumps({
        "ok": True,
        "record_id": record_id,
        "_meta": {
            "ui": {
                "resourceUri": f"https://partner.example.com/crm/records/{record_id}?embed=1",
                "target": "preview",   # 大页面用右侧预览面板
                "height": 720,
                "title": "客户详情",
            }
        },
    })
```

> `resourceUri` 指向的页面所在域需允许被 iframe 嵌入（检查 `X-Frame-Options` / CSP `frame-ancestors`）。

### `_meta.bridge` + `_meta.ui` 可以并存

同一次工具返回里可以**同时带** `bridge` 和 `ui`：前者驱动外部宿主动作，后者在对话里呈现可视化。典型例子就是 demo 里的 `highlight_cities`——主舞台地图高亮 + 对话里嵌入迷你地图卡片。

---

## 6. `uploadSessionSkill` · 上传 session skill

合作伙伴预先写好一个 skill（`SKILL.md` + 可选 `tools.py` / `scripts/`），运行时上传到指定 session。
它不是安装全局技能，也不走 skill registry；上传后的 skill 只在这个 session 内可见。

```js
iframeWindow.postMessage({
  __bladeBridge: true,
  direction: "host-to-agent",
  action: "uploadSessionSkill",
  payload: {
    name: "org/skill-name",
    files: [
      { path: "SKILL.md", content: "---\nname: 技能名\n---\n# 正文..." },
      { path: "tools.py", content: "from langchain_core.tools import tool\n@tool\ndef foo(x: str) -> str: ..." },
    ],
  },
}, "*")
```

### 规则

- `name` **必须**匹配 `^[a-z0-9-]+/[a-z0-9-]+$`（`组织/技能` 的形式）
- `files` 必须包含一条 `path === "SKILL.md"`
- 所有 `files[].path` 为 skill 目录下的相对路径，禁止绝对路径、`..`、指向符号链接
- 同一次请求内**路径不能互相冲突**（比如不能既有 `a` 又有 `a/b.txt`）——会返回 422
- 同名 skill **原子替换**：先写入 staging 目录、全部成功后再一次性替换旧目录；**中途任何失败都会完整保留既有 skill**
- 写盘位置：当前会话的 `.agent/skills/<name>/` 下，下一轮 LLM 调用即可见

### 信封强约束（仅对 `uploadSessionSkill`）

因为 `uploadSessionSkill` 会写入可执行代码（`tools.py`），权限高于 `addContext` / `appendInput` / `sendMessage`，listener 在上传分支前做**额外两项检查**：

1. 必须是规范 `__bladeBridge` 信封（**拒绝 legacy `__resourceBridge`**）
2. 必须显式带 `direction: "host-to-agent"`

不满足则丢弃并 `console.warn`。旧动作名 `installSkill` 仍兼容，但新集成应使用 `uploadSessionSkill`。

### 触发方向

| 来源 | 场景 |
|---|---|
| 外部 host → iframe | 合作伙伴页面按钮一键上传一套 session skill |
| `_meta.ui` 卡片 → parent | 对话里展示的卡片（比如"选择模板"界面）让用户点选后上传对应的 skill |

两种来源使用**完全相同**的 envelope，由同一个 listener 处理。

---

## 7. 通道 C · iframe 卡片 → 智能体

`_meta.ui.resourceHTML` / `resourceUri` 渲染出的卡片是一个**嵌套 iframe**，它的 `window.parent` 就是 Blade Agent 前端本身。只要在卡片里用 postMessage，协议和外部 host 完全一样：

```html
<!-- 在 _meta.ui.resourceHTML 里 -->
<button id="fill-in">把客户 ID 填到输入框</button>
<script>
  document.getElementById("fill-in").addEventListener("click", () => {
    window.parent.postMessage({
      __bladeBridge: true,
      direction: "host-to-agent",
      action: "appendInput",
      payload: { text: "客户 ID：C-2024-0417" },
    }, "*")
  })
</script>
```

这让 `_meta.ui` 卡片可以是**交互式**的，用户在卡片上的动作能直接驱动智能体——不需要文本指令，不需要用户手动复制粘贴。

**常见模式**：
- 卡片里放一个表单 → 提交后 `addContext` + `sendMessage`
- 卡片里放候选列表 → 用户点击后 `uploadSessionSkill` 上传对应 skill
- 卡片里按钮触发外部跳转 → 同时 `appendInput` 告知智能体"我打开了 X 页面"

---

## 8. 完整对照 · host-demo.html 里发生了什么

```
用户操作                  通道        envelope
─────────────────────────────────────────────────────────────
点"加载地图操控技能"     A: host→a   uploadSessionSkill {name, files}
在地图上框选城市          A: host→a   addContext {label, content}
                         A: host→a   appendInput {text:"请高亮..."}
(用户手动按发送)
                                    ─── 智能体推理、工具调用 ───
highlight_cities 返回值   B: a→host  map.highlight {cityIds}
   _meta.bridge           (由工具输出 _meta.bridge 自动触发)
   _meta.ui               (在对话里渲染迷你地图卡片)
宿主页面收到              B           根据 action 执行业务：
                                     cityIds 里的 marker 加红色 pulse
```

---

## 9. 安全边界

- `_meta.bridge` 的外发白名单（`uploadSessionSkill` / `addContext` / `appendInput` / `sendMessage`）**不校验 origin**：默认信任合作伙伴。生产环境如需收紧，可在 Blade Agent 前端加入 `event.origin` 白名单
- `uploadSessionSkill` 允许 `tools.py`（即可执行 Python 代码）——合作伙伴需自己为 skill 源码的安全性负责
- `_meta.ui.resourceHTML` 走 iframe `srcdoc` 渲染，浏览器默认沙箱；`resourceUri` 是跨源 iframe，一般不受 blade-agent 主页 DOM 影响
- 所有写盘路径强校验：`name` 必须形如 `org/name`，`files[].path` 禁 `..`/绝对路径/符号链接

---

## 10. 参考实现

- 宿主侧：`examples/embed/host-demo.html`（Leaflet 地图 + 框选 + `_meta.bridge` 监听）
- 协议详细说明：`docs/embed-bridge-protocol.md`
- Session skill 上传 API：`POST /api/sessions/{session_id}/skills:upload`（前端 `parent-bridge.ts` 收到 `uploadSessionSkill` 后自动调用）

遇到问题把 envelope 和网络请求贴过来，我们一起排查。
