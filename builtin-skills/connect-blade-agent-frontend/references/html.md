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
