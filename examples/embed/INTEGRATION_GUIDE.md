# 静态页面接入指南（blade-agent.js）

不用 npm、不用任何前端框架，把 Blade Agent 聊天嵌进任意网页——CMS、门户、老系统的 JSP/PHP 页面都可以。React 项目请改用 `@blade-hq/agent-react`（见 [`../react-sdk-example/`](../react-sdk-example/)）。

## 一、两步接入

```html
<!-- 1. 主脚本前放宿主兜底，避免地址错误、网络/CORS 失败或定义超时导致空白。 -->
<style>
  blade-chat:not(:defined)::after,
  blade-chat[data-blade-chat-error]::after {
    content: "正在加载聊天组件…"; display: grid; min-height: 120px;
    place-items: center; padding: 24px; color: #667085; text-align: center;
  }
  blade-chat[data-blade-chat-error]::after { content: attr(data-blade-chat-error); color: #a12d24; }
</style>
<script>
  (() => {
    const chats = () => document.querySelectorAll("blade-chat")
    let errorMessage = ""
    const show = (message) => { errorMessage = message; chats().forEach((chat) => chat.setAttribute("data-blade-chat-error", message)) }
    const clear = () => { errorMessage = ""; chats().forEach((chat) => chat.removeAttribute("data-blade-chat-error")) }
    new MutationObserver(() => { if (errorMessage) show(errorMessage) }).observe(document, { childList: true, subtree: true })
    const timer = setTimeout(() => { if (!customElements.get("blade-chat")) show("聊天组件加载超时，请检查网络和 SDK 地址") }, 10_000)
    const onScriptError = (event) => {
      if (!(event.target instanceof HTMLScriptElement)) return
      clearTimeout(timer); show("聊天组件加载失败，请检查网络、跨域设置和 SDK 地址")
    }
    window.addEventListener("error", onScriptError, true)
    window.addEventListener("blade-agent:ready", () => { clearTimeout(timer); window.removeEventListener("error", onScriptError, true); clear() }, { once: true })
  })()
</script>
<!-- 2. 引入单文件产物（由 Blade 前端静态托管，路径固定为 /sdk/blade-agent.js） -->
<script src="https://<Blade 前端地址>/sdk/blade-agent.js"></script>

<!-- 3. 放一个 <blade-chat> 自定义元素 -->
<blade-chat base-url="https://<Blade 后端地址>"></blade-chat>
```

- `base-url`：Blade Agent **后端**地址（形如 `http://<主机>:8020`），只要域名和端口、不带路径。注意别填成 Blade OS 页面地址。
- `session-id`（可选）：不传自动新建会话；传了则接续既有会话。
- `theme`（可选）：`dark` 切内置深色主题，不传或 `light` 为默认浅色。组件在 Shadow DOM 内，页面上的 `data-theme` 属性对它无效，只认这个属性。
- 组件渲染在 Shadow DOM 内，样式与宿主页面互不干扰；给 `blade-chat` 设个高度即可（默认块级元素）。
- 未登录时组件自带登录引导（弹窗授权）；同一 `base-url` 的多个 `<blade-chat>` 共享一条连接和一份鉴权。

完整可运行示例见本目录 [`index.html`](index.html)，把两处地址换成你的部署地址、用任意静态服务器打开即可（跨域时需管理员把你的页面 origin 加进后端 `BLADE_SDK_AUTH_ALLOWED_ORIGINS`）。

## 二、页面协作（可选进阶）

`window.BladeAgent.getChat(element)` 返回一个 Promise，resolve 出与 npm SDK 同构的会话对象（`AgentSession`）：

```html
<script>
  BladeAgent.getChat(document.querySelector("blade-chat")).then((chat) => {
    // 保存会话 id，下次加载写回 <blade-chat session-id="..."> 即可接续对话
    localStorage.setItem("blade-session-id", chat.sessionId)

    // 智能体 → 页面：技能工具返回值里的 _meta.bridge 会以指令形式送达这里。
    // action 字符串是技能作者与页面开发者之间的约定，payload 内容自定义
    chat.onCommand("map.highlight", (payload) => {
      // 按你的业务处理，例如在地图上高亮点位
    })

    // 页面 → 智能体
    chat.attach("选中点位", { lng: 116.4, lat: 39.9 }) // 变成输入框里的附件
    chat.insertText("请分析这个区域")                   // 往输入框追加文字（不发送）
    chat.send("这里适合开店吗？")                       // 直接发消息
  })
</script>
```

会话对象的完整能力（状态订阅、事件、stop/compact 等）与 `@blade-hq/agent-client` 的 `AgentSession` 一致，文档见 `web/packages/agent-client/README.md`（随 SDK 交付）。

## 三、整页 iframe 嵌入（另一种形态）

如果你不想嵌组件，而是把 Blade 的聊天页面整个用 iframe 嵌进自己的系统，宿主页面可用 npm 包 `@blade-hq/agent-client` 的 `connectEmbedded()` 获得同构的协作 API（`onCommand` / `attach` / `send` 等原样复用）。详见 agent-client README 的「iframe 嵌入形态」章节。

## 常见问题

| 现象 | 原因与解法 |
| --- | --- |
| 页面报 `BladeAgent is not defined` | script 未加载成功，检查 `/sdk/blade-agent.js` 地址 |
| 组件一直显示连接中 | `base-url` 不可达，或后端未允许你的页面 origin 跨域 |
| 登录弹窗被拦截 | 浏览器设置允许该站点弹窗 |
| 登录报 403 来源未允许 | 让管理员把页面 origin 加进后端 `BLADE_SDK_AUTH_ALLOWED_ORIGINS` |
| `onCommand` 收不到指令 | 确认技能工具返回值里写了 `_meta.bridge`，action 拼写与注册一致 |
