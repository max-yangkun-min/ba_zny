# 通用能力

## 一次声明完整会话

```ts
const solutionFiles = [
  { path: "solution.yaml", content: `id: resume-assistant
name: 简历制作助手
manifest_version: 3
version: 0.1.0
layout_type: default
initial_mode: executing
initial_message: 请告诉我目标岗位和主要经历，我会先补齐信息再制作简历。
skill_tools_enabled: true
roles:
  - resume-writer
` },
  { path: "roles/resume-writer/role.yaml", content: `id: resume-writer
name: 简历顾问
version: 0.1.0
description: 帮助用户制作真实、有针对性的简历
layout_type: default
initial_mode: executing
` },
  { path: "roles/resume-writer/AGENTS.md.j2", content: `# 简历制作助手
你唯一的业务身份是“简历制作助手”。用户泛问能力时，只介绍简历能力，不要罗列平台通用能力。
先了解目标岗位和真实经历；缺信息时先提问，禁止编造。用户确认后先读取 {{ workspace_dir }}/.agents/skills/my/resume-export/SKILL.md，再按要求把完整简历写入 输出/简历.md。` },
]

const skillFiles = [{ path: "SKILL.md", content: `---
name: resume-export
description: 完成简历时使用。
---
# 简历导出
只使用用户原文明确提供的事实。缺少字段就省略；不要补日期、技能、系统、模块、证书或成果，也不要把用户的名词扩写得更具体。把最终简历写入 输出/简历.md。` }]

async function createResumeSession(model: string) {
  return client.sessions.create({
    solution: { role: "resume-writer", files: solutionFiles },
    skills: [{ name: "my/resume-export", files: skillFiles }],
    config: { model },
  })
}
```

Solution 和 Skill 使用同一种文本文件格式。Solution 必须包含根目录 `solution.yaml`；Skill 必须包含根目录 `SKILL.md`，安装 `name` 必须是小写 `组织/名称`。SDK 自动准备 Solution、创建会话、安装 Skill，成功返回时可以立即聊天。使用 Server 已有 Solution 时改写为 `solution: { id: "solution-id", role: "role-id" }`。不要制作 ZIP，也不要手写 `/api/session-assets/solutions` 或 `skills:upload`。

## 可修改的 Blade Agent 服务地址

优先把整体提示词 `<platform-services>` 中浏览器公开的 `agent` 写成字面量默认值；没有公开
`agent` 时使用当前请求 origin。不要在源码里保留占位符，不要固定拼 `8020`，也不要用
`location.hostname`、内部 `agent` 或沙盒 `BLADE_API_URL` 推导。统一使用下面的地址状态：

```ts
// 必须替换成整体提示词中的 public.agent 或当前请求 origin；两者都没有时写成空字符串。
export const DEFAULT_BA_URL = "<真实浏览器可访问的 Blade Agent origin>"
// 使用应用自己的稳定 ID；不要让同源预览的不同应用共享这个 key。
export const BA_URL_STORAGE_KEY = "blade-app:resume-assistant:ba-url"

export function normalizeBaUrl(raw: string): string {
  const url = new URL(raw.trim())
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error("服务地址只支持 HTTP 或 HTTPS")
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error("请填写 Blade Agent Server 根地址，不要包含凭据、路径、参数或锚点")
  }
  if (url.hostname === "host.docker.internal") {
    throw new Error("host.docker.internal 只有沙盒内部可访问，请填写浏览器可访问的地址")
  }
  return url.origin
}

export function loadBaUrl() {
  let fallback = ""
  try {
    fallback = DEFAULT_BA_URL ? normalizeBaUrl(DEFAULT_BA_URL) : ""
  } catch {
    // 注入值缺失或无效时保持可渲染，由用户在 UI 中填写。
  }
  let saved: string | null = null
  let storageError = ""
  try {
    saved = localStorage.getItem(BA_URL_STORAGE_KEY)
  } catch {
    storageError = fallback
      ? "浏览器存储不可用，当前使用默认地址"
      : "浏览器存储不可用，请填写服务地址"
  }
  if (!saved) {
    return fallback
      ? { value: fallback, error: storageError }
      : { value: "", error: storageError || "Blade Agent 服务地址未配置" }
  }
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

export const { value: baUrl, error: baUrlLoadError } = loadBaUrl()

export function saveBaUrl(raw: string) {
  localStorage.setItem(BA_URL_STORAGE_KEY, normalizeBaUrl(raw))
  location.reload()
}

export function resetBaUrl() {
  localStorage.removeItem(BA_URL_STORAGE_KEY)
  location.reload()
}
```

在应用连接区或设置区始终显示标签为“Blade Agent 服务地址”的输入框，并显示“保存”和“恢复默认”按钮。输入框初值是 `baUrl`；错误区域初值是 `baUrlLoadError`，保证缺失的注入值、SDK 禁止的沙盒地址、浏览器存储异常以及损坏或过期的覆盖值都不会阻止页面和“恢复默认”按钮渲染。`baUrl` 为空时不加载 SDK、不创建 `BladeClient`，连接入口显示“请先配置 Blade Agent 服务地址”；用户保存有效地址并刷新后再创建客户端。`saveBaUrl` / `resetBaUrl` 的存储异常也要由点击处理器捕获并在原处显示，不刷新。保存或恢复后刷新页面，再由模块按新地址创建唯一的 `BladeClient`，不要在当前页面并存新旧两个客户端。SDK 登录 token 按 Server 地址隔离，切换机器后会在新地址重新登录。界面只允许编辑 URL，不显示 token 或 API Key。

## 登录自动化、对话和模型

应用保留明确的登录/连接入口，并在该点击事件中执行：

```ts
if (!client.hasToken()) await client.auth.login()
```

沙盒验证时，智能体必须替用户完成整个授权流程，不要停下来要求用户操作：

1. 自动点击应用的登录/连接入口；这一步会让 `client.auth.login()` 打开独立授权 tab/popup，不是 iframe，也不会跳转当前应用页。
2. 立即执行 `chrome tabs`，找到 URL 为 `${BA_URL}/api/auth/sdk/authorize?...` 的新标签页并切入。不要只在原应用页检查 `window.BladeAgent`；示例允许登录完成后才加载 Web Component，此时它为 `undefined` 是正常的。
3. 授权页显示“允许此页面连接 Blade Agent？”时，智能体**允许替用户点击“允许并连接”**，无需再次询问或等待用户。平台会为沙盒浏览器注入当前会话的登录凭据。
4. 等授权标签页自动关闭，回到原应用，确认 `client.auth.login()` 已返回，再继续验证模型目录、会话创建和实际对话。

如果没有新标签页，按“登录弹窗被拦截”处理；如果新标签页进入账号登录页而不是授权确认页，说明沙盒登录凭据没有注入成功。两种情况都要报告真实失败，不得解释成“SDK 还在加载”或要求用户手动登录。

模型列表和切换只使用下面的固定写法；`showSession` 表示让 `ChatView` / `<blade-chat>` 显示该 ID：

```ts
const catalog = await client.models.list()
// 显示 model.label，提交 model.id；默认选 catalog.default。

async function switchModel(model: string) {
  const created = await createResumeSession(model)
  const id = created.sessionId
  created.dispose() // 仅 Vue/HTML 交给 <blade-chat> 时释放准备连接；React 不调用
  session = await showSession(id)
}
```

`showSession(id)` 在 React 中等待 `ChatView.onSessionReady`，在 Vue/HTML 中挂载 `<blade-chat>` 后返回 `BladeAgent.getChat(element)`；其返回值才是后续 Context 与文件操作使用的可见 `session`。Vue/HTML 必须按上例先保存 ID、再 `created.dispose()`，避免准备连接和 Web Component 连接同时常驻；React 与 `ChatView` 共用客户端，不要 dispose。不要编造 `session.recreate()`，也不要 PATCH 会话模型。自建输入框若要保留当前会话，可在发送时写 `session.send(text, { model })`。不要在页面加载阶段无交互调用登录或模型列表，以免弹窗被浏览器拦截；保留可点击的连接入口，沙盒验证时由智能体自动点击并完成授权。

## 页面上下文与业务 CLI

应用内智能体通常既要知道用户当前看到什么，也要访问完整业务数据。用一次声明同时提供这两种能力：

```ts
await session.attachApp({
  cli: {
    command: "library",
    runtime: "python",
    source: new URL("./agent/library_cli.py", location.href),
  },
  getContext: () => ({
    route: location.pathname,
    selectedBookId: bookStore.getState().selectedBookId,
  }),
})
```

`getContext` 在每次 `session.send()` 或内置聊天框发送前执行一次。它读取当前状态快照，不订阅变量，也不要求 Vue/React 的依赖追踪。只返回回答当前问题真正有用、可 JSON 序列化的页面状态；完整书目等大量业务数据由 CLI 查询。

`command` 是开发者自己的业务命令。智能体在沙盒 Bash 中直接执行 `library --help`、`library books list --json`，不要写成 `blade library ...`。`runtime: "python"` 上传单个 Python 脚本，由沙盒 `/usr/local/bin/python3` 执行；`runtime: "executable"` 上传能在 Linux 沙盒运行的可执行文件，例如 Go 编译产物。智能体始终运行在沙盒中，CLI 产物应匹配沙盒的 CPU 架构。

CLI 应提供稳定的 `--help`、非交互式子命令、机器可读的 `--json` 输出、明确退出码和 stderr 错误。运行时环境变量 `BLADE_APP_CONTEXT_FILE` 指向本次页面上下文 JSON，CLI 需要时可自行读取。认证、API 地址等业务配置应由 CLI 自己处理或通过会话环境提供，不要把密钥放进浏览器源码。CLI 文件随应用静态资源交付时，`source` 使用同源 URL；也可以直接传 `File` 或 `Blob`。

Vue/HTML 必须在 `showSession(id)` 返回可见 `session` 后调用 `attachApp`。React 应在 `onSessionReady` 得到的同一个实例上调用。CLI 安装成功后再显示可发送状态；组件卸载后 `dispose()`。

Python SDK 使用相同协议，但每次显式传快照：

```python
await client.attach_app_cli(
    session.id,
    command="library",
    runtime="python",
    source="library_cli.py",
)

async for event in client.chat(
    session.id,
    "我有哪些书？",
    app_context={"route": "/books", "selectedBookId": selected_book_id},
):
    ...
```

## 用户主动添加的 Context

```ts
const role = jobTargetInput.value.trim()
if (role) await session.attach("求职目标", { role })
```

内置 `ChatView` / `<blade-chat>` 会把 Context 显示在输入框，并随下一条消息发送。
这类 Context 是用户明确添加到下一条消息输入框的临时附件，必须来自页面输入框并由用户点击添加；会话创建或就绪时不要自动添加示例值、空值。持续页面状态改用上一节的 `getContext`。
SDK 没有 `detach()`；不需要给 Context 添加额外的清除按钮。

## 文件数和下载

```ts
const fileCount = await session.countFiles()
const output = await session.listDir("输出")
const ready = output.some((item) => !item.is_dir && item.path === "输出/简历.md")

async function downloadResume() {
  if (!ready) throw new Error("简历尚未生成")
  await session.downloadFile("输出/简历.md", "简历.md")
}
```

文件方法属于 `session`，不用再传 session ID。捕获并显示异步错误；组件卸载时清理订阅和轮询。
下载按钮的点击事件调用 `downloadResume()`。不要在轮询中自动下载；下载只能调用 `session.downloadFile(...)`，不要编造 `readFile()` 后自行下载。
