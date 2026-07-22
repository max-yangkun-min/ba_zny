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

## 登录、对话和模型

在真实点击事件中执行：

```ts
if (!client.hasToken()) await client.auth.login()
```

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

`showSession(id)` 在 React 中等待 `ChatView.onSessionReady`，在 Vue/HTML 中挂载 `<blade-chat>` 后返回 `BladeAgent.getChat(element)`；其返回值才是后续 Context 与文件操作使用的可见 `session`。Vue/HTML 必须按上例先保存 ID、再 `created.dispose()`，避免准备连接和 Web Component 连接同时常驻；React 与 `ChatView` 共用客户端，不要 dispose。不要编造 `session.recreate()`，也不要 PATCH 会话模型。自建输入框若要保留当前会话，可在发送时写 `session.send(text, { model })`。不要在页面加载时调用登录或模型列表；先等待用户点击，再依次登录、读取模型、创建会话。

## Context

```ts
const role = jobTargetInput.value.trim()
if (role) await session.attach("求职目标", { role })
```

内置 `ChatView` / `<blade-chat>` 会把 Context 显示在输入框，并随下一条消息发送。
Context 必须来自页面输入框并由用户点击添加；会话创建或就绪时不要自动添加示例值、空值。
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
