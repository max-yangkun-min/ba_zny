# 默认界面布局

这是接入 Blade Agent 的推荐界面。除非用户明确要求别的样子，一律按这个方案做，不要自己发明布局。

## 整体骨架

左边大部分空间是应用原有的业务界面，右边是对话面板，中间一条可拖动的分割线。

- 对话面板默认宽 `400px`，最小 `320px`，最大视口宽度的一半。
- 用户拖出来的宽度存进 localStorage，key 和服务地址一样带应用自己的 ID，例如 `blade-app:resume-assistant:chat-width`。
- 视口宽度小于 `900px` 时，对话面板改成覆盖在业务界面之上的全宽抽屉，分割线隐藏。
- 对话面板顶部有自己的工具条。**不要去改宿主应用的全局导航栏**，助手只占自己那一列。

## 配色

业务界面和对话面板都用浅色白底。聊天组件默认就是浅色，什么都不做就是对的——**不要自己加深色主题、明暗切换开关，也不要跟随系统配色**，用户明确要求时才做。

宿主本身就是深色应用时，才切到组件内置的深色主题：

- **React**：`<ChatView theme="dark" />`。宿主整体已经是深色、祖先元素上写了 `data-theme="dark"` 的话，不传也会跟着变。
- **Vue / 原生 HTML**：`<blade-chat theme="dark">`。注意它渲染在 Shadow DOM 里，在页面上给 `<html>` 或 `<blade-chat>` 加 `data-theme="dark"` 不会生效，只有 `theme` 属性管用。

两边都是不传或传 `"light"` 即浅色。

要用自己的品牌色，就覆盖 CSS 变量（`--background`、`--foreground`、`--primary`、`--border` 等，值是不带 `hsl()` 的 HSL 三元组）。变量会继承进 Shadow DOM，两种接入方式都是直接对元素写：

```css
blade-chat {
  --primary: 262 83% 58%;
}
```

## 对话面板顶部工具条

左边是会话菜单按钮（三条横线图标），中间是当前会话标题，右边是设置按钮（齿轮图标）。

### 会话菜单

点击后在对话面板内部展开一层浮层：第一项是「新建对话」按钮，下面是历史对话列表。

- 每项显示会话标题和相对时间，当前会话高亮；不要显示 session ID。
- 会话标题就是 `intent`，由服务端在第一轮对话结束后自动生成，为空时显示「新对话」。每次打开菜单重新拉一次列表，标题才会更新。
- 点击列表项是**打开**这个会话，不是新建。

```ts
const page = await client.sessions.listSessionsPaginated({
  limit: 30,
  offset: 0,
  // solution.yaml 里的 id，必须填。
  solution_id: "resume-assistant",
})
// page.items 已经按置顶和创建时间排好序，直接渲染，不要再排一遍。
// page.total 大于已加载数量时，用 offset 追加下一页。
```

`solution_id` 漏掉的话，列表会把用户在 Blade Agent 里的所有会话都列出来，包括和这个应用无关的。

只有 `client.hasToken()` 为真才自动拉列表。没有 token 时菜单里显示连接入口，等用户点击再走 `client.auth.login()`；不要在页面加载时自动调登录，弹窗会被浏览器拦截。

### 打开历史会话

把 sessionId 换成历史会话的 ID 交给同一个聊天视图，不要调用 `sessions.create`：

- React：`<ChatView key={sessionId} sessionId={sessionId} onSessionReady={setSession} />`
- Vue / HTML：按新 ID 重新挂载 `<blade-chat>`，再用 `BladeAgent.getChat(element)` 取新的可见 session。

**每次切换会话后，都要在新的可见 session 上重新调用一次 `attachApp`。** `attachApp` 绑在会话实例上，业务 CLI 也是按会话安装的。漏掉这一步，历史会话里的智能体看不到页面上下文、也执行不了业务命令，而且不会有任何报错。文件数轮询同样要跟着新 session 重建。

页面打开时：有历史会话就默认打开最近的一个，没有才显示「新建对话」引导。不要每次进应用都自动新建会话——用户想让别人看之前的结果，不是每次重跑一遍。

### 设置弹窗

弹窗里只有两项：

1. **Blade Agent 服务地址**：输入框加「保存」「恢复默认」两个按钮和错误提示区，实现照抄 [通用能力](operations.md) 的地址模块。
2. **对话模型**：下拉框，遍历 `catalog.models` 显示 `model.label`、提交 `model.id`，默认选 `catalog.default`。

模型选择只决定**下一个新建对话**用哪个模型，保存后当前会话不变、不重建。Blade Agent 没有修改已有会话模型的接口，`sessions.create` 是换模型的唯一方式，所以要在下拉框旁边写明「新建对话时生效」，不能在用户改模型时悄悄丢掉当前对话。

设置按钮必须始终可以点开，包括地址没配、SDK 加载失败、还没登录的时候。地址没配好时，对话面板显示「未配置 Blade Agent 服务地址」和一个直接打开设置弹窗的按钮；不要把设置藏进只有连接成功后才渲染的区域。

## 可拖动分割线

- 感应区宽 `12px`，视觉上只画 `1px` 的线（用居中的伪元素），`cursor: col-resize`。
- 用 pointer 事件加 `setPointerCapture`，不要在 `document` 上挂 mousemove——指针移出窗口会丢事件，面板会卡在半途。
- 拖动期间给 `<body>` 加 `user-select: none`，结束时移除，否则会一路选中业务界面的文字。
- 双击分割线恢复默认宽度。
- 分割线加 `role="separator"`、`aria-orientation="vertical"` 和 `tabindex="0"`，左右方向键每次调 16px。

```ts
const MIN_WIDTH = 320
const DEFAULT_WIDTH = 400
const clampWidth = (px: number) =>
  Math.min(Math.max(px, MIN_WIDTH), Math.round(window.innerWidth / 2))

function startResize(event: PointerEvent) {
  const handle = event.currentTarget as HTMLElement
  handle.setPointerCapture(event.pointerId)
  document.body.style.userSelect = "none"
  const startX = event.clientX
  const startWidth = chatWidth
  const onMove = (moveEvent: PointerEvent) => {
    // 面板在右边，指针左移变宽，所以用 startX 减去当前位置。
    setChatWidth(clampWidth(startWidth + (startX - moveEvent.clientX)))
  }
  const onUp = () => {
    handle.removeEventListener("pointermove", onMove)
    handle.removeEventListener("pointerup", onUp)
    document.body.style.userSelect = ""
    localStorage.setItem(CHAT_WIDTH_KEY, String(chatWidthRef.current))
  }
  handle.addEventListener("pointermove", onMove)
  handle.addEventListener("pointerup", onUp)
}
```

```css
.blade-resizer {
  flex: 0 0 12px;
  cursor: col-resize;
  position: relative;
  touch-action: none;
}
.blade-resizer::after {
  content: "";
  position: absolute;
  inset-block: 0;
  left: 50%;
  width: 1px;
  transform: translateX(-50%);
  background: currentColor;
  opacity: 0.15;
}
.blade-resizer:hover::after { opacity: 0.4; }
```

React 里 `onUp` 要读 ref 而不是闭包里的旧宽度，否则存进 localStorage 的是拖动开始前的值。

## 不要这样做

- 不要把对话做成浮在右下角的圆形气泡窗。用户要一边看业务界面一边看对话，气泡挡住内容又只能开很小。
- 不要用 `<iframe>` 嵌 Blade Agent 的网页版代替聊天组件。
- 不要在业务界面和对话面板之间做整块的折叠动画；拖动要跟手，宽度直接跟着指针走。
