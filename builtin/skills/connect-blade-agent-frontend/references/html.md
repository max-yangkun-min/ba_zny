# 原生 HTML

```html
<label>Blade Agent 服务地址 <input id="ba-url" /></label>
<button id="save-ba-url">保存</button>
<button id="reset-ba-url">恢复默认</button>
<p id="ba-url-error" role="alert"></p>
<button id="start">开始</button>
<p id="agent-error" role="alert"></p>
<div id="chat"></div>
<script>
  // 必须替换成 public.agent 或当前请求 origin；两者都没有时写成空字符串。
  const DEFAULT_BA_URL = "<真实浏览器可访问的 Blade Agent origin>"
  const BA_URL_STORAGE_KEY = "blade-app:resume-assistant:ba-url"
  const normalizeBaUrl = (raw) => {
    const url = new URL(raw.trim())
    if (!["http:", "https:"].includes(url.protocol)) throw new Error("服务地址只支持 HTTP 或 HTTPS")
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      throw new Error("请填写 Blade Agent Server 根地址")
    }
    if (url.hostname === "host.docker.internal") {
      throw new Error("host.docker.internal 只有沙盒内部可访问，请填写浏览器可访问的地址")
    }
    return url.origin
  }
  const loadBaUrl = () => {
    let fallback = ""
    try {
      fallback = DEFAULT_BA_URL ? normalizeBaUrl(DEFAULT_BA_URL) : ""
    } catch {
      // 注入值缺失或无效时保持可渲染，由用户在 UI 中填写。
    }
    let saved = null
    let storageError = ""
    try {
      saved = localStorage.getItem(BA_URL_STORAGE_KEY)
    } catch {
      storageError = fallback
        ? "浏览器存储不可用，当前使用默认地址"
        : "浏览器存储不可用，请填写服务地址"
    }
    if (!saved) return fallback
      ? { value: fallback, error: storageError }
      : { value: "", error: storageError || "Blade Agent 服务地址未配置" }
    try {
      return { value: normalizeBaUrl(saved), error: "" }
    } catch {
      return {
        value: fallback,
        error: fallback
          ? "已忽略无效的已保存地址，请重新保存或恢复默认"
          : "已保存的地址无效，请重新填写或恢复默认",
      }
    }
  }
  const { value: baUrl, error: baUrlLoadError } = loadBaUrl()
  const baUrlInput = document.querySelector("#ba-url")
  const baUrlError = document.querySelector("#ba-url-error")
  baUrlInput.value = baUrl
  baUrlError.textContent = baUrlLoadError

  document.querySelector("#save-ba-url").onclick = () => {
    try {
      localStorage.setItem(BA_URL_STORAGE_KEY, normalizeBaUrl(baUrlInput.value))
      location.reload()
    } catch (error) {
      baUrlError.textContent = error instanceof Error ? error.message : "服务地址无效"
    }
  }
  document.querySelector("#reset-ba-url").onclick = () => {
    try {
      localStorage.removeItem(BA_URL_STORAGE_KEY)
      location.reload()
    } catch (error) {
      baUrlError.textContent = error instanceof Error ? error.message : "无法清除已保存的服务地址"
    }
  }

  window.__BLADE_CONFIG__ = {
    baUrl,
    ready: baUrl ? new Promise((resolve, reject) => {
      const sdk = document.createElement("script")
      sdk.src = baUrl + "/sdk/blade-agent.js"
      sdk.onload = () => resolve(window.BladeAgent)
      sdk.onerror = () => reject(new Error("Agent SDK 加载失败"))
      document.head.appendChild(sdk)
    }) : null,
  }
</script>
<script type="module">
  const { baUrl, ready } = window.__BLADE_CONFIG__
  const agentError = document.querySelector("#agent-error")
  const showError = (error) => {
    agentError.textContent = error instanceof Error ? error.message : "连接 Blade Agent 失败"
  }
  let BladeAgent
  let client
  try {
    if (!ready) throw new Error("请先配置 Blade Agent 服务地址")
    BladeAgent = await ready
    client = new BladeAgent.BladeClient({ baseUrl: baUrl })
  } catch (error) {
    showError(error)
  }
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
      if (!client) throw new Error("Agent SDK 尚未加载，请检查服务地址后重试")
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

## BA 地址设置

默认地址必须是整体提示词 `<platform-services>` 中浏览器公开的 `agent`，缺失时使用当前请求
origin，不能固定拼 `8020` 或用 `location.hostname` 猜测。两者都没有时把 `DEFAULT_BA_URL`
写成空字符串；上例会保持地址编辑器可用，不加载 SDK。localStorage key 中的
`resume-assistant` 要替换成应用自己的稳定 ID，避免同源预览的应用互相覆盖。上例先读取用户
保存的覆盖值，再动态加载对应 Server 的 SDK；必须等待 `ready` 后才能读取
`window.BladeAgent`。地址输入框、保存和恢复默认始终可见；切换地址通过刷新页面重建唯一
客户端，不在同一页面并存多个客户端。

加载失败、地址无效、未登录、授权被拒、会话创建失败都要把原因显示在页面上并留重试入口。不要写"本地规则助手"这类兜底分支——它会把真实故障伪装成正常。
