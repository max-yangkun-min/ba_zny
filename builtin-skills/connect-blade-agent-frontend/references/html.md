# 原生 HTML

```html
<script src="http://BA地址/sdk/blade-agent.js"></script>
<button id="start">开始</button>
<div id="chat"></div>
<script>
  const baUrl = "http://BA地址"
  const client = new BladeAgent.BladeClient({ baseUrl: baUrl })
  let session

  async function showSession(sessionId) {
    const chat = document.createElement("blade-chat")
    chat.setAttribute("base-url", baUrl)
    chat.setAttribute("session-id", sessionId)
    chat.style.cssText = "display:block;height:640px"
    document.querySelector("#chat").replaceChildren(chat)
    return BladeAgent.getChat(chat)
  }

  document.querySelector("#start").onclick = async () => {
    try {
      if (!client.hasToken()) await client.auth.login()
      const created = await client.sessions.create({
        solution: { files: solutionFiles, role: "resume-writer" },
        skills: [{ name: "my/resume", files: skillFiles }],
        config: { model: selectedModel },
      })
      const id = created.sessionId
      created.dispose()
      session = await showSession(id)
      await session.attachApp({
        cli: {
          command: "library",
          runtime: "python",
          source: new URL("./agent/library_cli.py", location.href),
        },
        getContext: () => ({
          route: location.pathname,
          selectedBookId: selectedBookId,
        }),
      })
    } catch (error) {
      showError(error)
    }
  }
</script>
```

脚本放在元素之后。`solutionFiles`、`skillFiles`、`selectedModel`、业务 CLI 和 `getContext` 按 [通用能力](operations.md) 定义。Context、文件计数和下载只使用 `showSession()` 返回的 `session`。只有普通无 Solution 对话才可直接静态写 `<blade-chat base-url="...">`；声明式会话必须创建成功后再挂载准确的 `session-id`。

错误和 loading 节点放在始终可见的页面外壳中，不能放进尚未显示的聊天容器。求职目标使用独立输入框和“添加 Context”按钮调用 `session.attach(...)`；不要在 `start` 中弹窗并强制用户先填 Context。模型切换后以新 `showSession()` 返回值覆盖 `session`。

模型目录不是数组。必须从 `models` 字段遍历，并使用 `default` 作为默认值：

```js
const catalog = await client.models.list()
for (const model of catalog.models) {
  modelSelect.add(new Option(model.label, model.id))
}
modelSelect.value = catalog.default
```

文件数轮询只保留一个定时器，并绑定启动轮询时的可见会话：

```js
let fileTimer

function startFilePolling() {
  clearInterval(fileTimer)
  const visibleSession = session
  if (!visibleSession) return
  const refresh = async () => {
    const count = await visibleSession.countFiles()
    fileCount.textContent = `文件 ${count} 个`
  }
  void refresh()
  fileTimer = setInterval(() => void refresh(), 3000)
}

addEventListener("beforeunload", () => clearInterval(fileTimer))
```

Context 按钮使用固定、可理解的名称：`session.attach("求职目标", { role: contextInput.value })`。

## BA 地址来自运行时配置时

应用部署后由用户浏览器打开，`BA_URL` 必须是那台浏览器能解析的地址。沙盒里的 `BLADE_API_URL`（`host.docker.internal`、`127.0.0.1`）只给沙盒内的命令用，写进前端配置会让登录授权页打不开。没有确定的对外地址时，按当前页面主机名推导：

```js
const configured = window.__APP_AGENT_CONFIG__?.baseUrl || ""
const baUrl = (() => {
  if (!configured) throw new Error("未配置 Agent 服务地址")
  const url = new URL(configured)
  // 沙盒内部主机名在用户浏览器里解析不到：换成当前页面的主机名，端口保持不变。
  if (["host.docker.internal", "localhost", "127.0.0.1"].includes(url.hostname)) {
    url.hostname = location.hostname
    // 页面是 https 时，http 的 SDK 和接口会被浏览器按混合内容拦掉，协议也要跟上。
    if (location.protocol === "https:") url.protocol = "https:"
  }
  return url.origin
})()
```

SDK 地址只能在运行时拼出来时，先建就绪 Promise，业务代码 `await` 它再用；不要 `async` 注入后立刻读 `window.BladeAgent`：

```html
<script>
  window.__BLADE_SDK_READY__ = new Promise((resolve, reject) => {
    const sdk = document.createElement("script")
    sdk.src = baUrl + "/sdk/blade-agent.js"
    sdk.onload = () => resolve(window.BladeAgent)
    sdk.onerror = () => reject(new Error("Agent SDK 加载失败"))
    document.head.appendChild(sdk)
  })
</script>
<script type="module">
  const BladeAgent = await window.__BLADE_SDK_READY__
</script>
```

加载失败、未登录、授权被拒、会话创建失败都要把原因显示在页面上并留重试入口。不要写"本地规则助手"这类兜底分支——它会把真实故障伪装成正常。
