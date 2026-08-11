---
name: connect-blade-agent-frontend
description: 当 React、Vue 或原生 HTML 应用需要 AI 功能、AI 助手、智能问答、智能体能力，或明确要求连接 Blade Agent 时使用。通过 Agent SDK 接入对话、页面上下文、开发者自有业务 CLI、Skill/Solution 和文件能力。
metadata:
  blade_builtin: true
---

# 连接 Blade Agent 前端

用户不需要先知道 Blade Agent。当用户说“增加 AI 功能”“加一个 AI 助手”“做智能问答”或“增加智能体能力”时，就使用本 Skill 把应用连接到 Blade Agent；不要等用户明确说出 BA，也不要在前端另接一套模型 API 重做智能体运行时。

**弱模型执行约束：** 不要使用会污染路径的 read/write 工具；先 `cd` 到项目目录，再用 shell heredoc 写字面量相对路径并读回核对。

先记住当前 `SKILL.md` 所在目录是 `<skill_dir>`。所有链接都相对它：React 只读 `<skill_dir>/references/react.md`，Vue 只读 `<skill_dir>/references/vue.md`，HTML 只读 `<skill_dir>/references/html.md`；然后读 `<skill_dir>/references/operations.md` 和 `<skill_dir>/references/layout.md`。这三份文档已经完整，不要再去 Pi、npm、`assets` 或其他目录拼装示例。

用户明确要做**演示模式 / 彩排 / 重放之前的对话**时，再读 `<skill_dir>/references/replay.md`；普通 AI 助手接入不需要它。

## 安装

- 先 `curl ${BA_URL}/api/version` 读出 `version`，SDK 装这个版本并在 `package.json` 里钉死，不要用 `^`、`latest` 或手填版本号——NPM 的 `latest` 常落后于 Server，装错版本会出现授权、事件与工具行为对不上的问题。这个版本号只用于决定装哪个包，不要写进应用代码做版本比较。
- 联网：`pnpm add @blade-hq/agent-client@<version>`；React 再装 `@blade-hq/agent-react@<version>`。
- 断网：React/Vue 读取 `${BA_URL}/sdk/npm/manifest.json` 并安装其中的 tgz（版本已与 Server 一致）。Vue/HTML 的聊天 UI 加载 `${BA_URL}/sdk/blade-agent.js`。
- Git Release Tag 同时决定镜像和 SDK 包版本；Server ≥1.1.1 要求 SDK ≥1.1.1，未声明版本的旧 SDK 会被拒绝。

## 规则

1. `BA_URL` 指向 Server 根地址，不带 `/api`；一个地址只创建一个 `BladeClient`。
2. 用 `client.sessions.create({ solution, skills, config })` 声明完整会话；不要手写 Solution/Skill 上传顺序或后端蛇形字段。
3. Solution 和 Skill 都用 `{ path, content }[]` 声明并随应用交付；不要制作 ZIP，也不要给最终用户显示“上传 Skill/Solution”。
4. 沙盒内测试登录必须自动闭环：智能体可以且应当替用户点击应用的登录/连接入口；`client.auth.login()` 会打开独立授权 tab/popup，立即列出浏览器标签页，进入 `${BA_URL}/api/auth/sdk/authorize`，点击“允许并连接”，等授权页关闭后回到应用继续验证。**授权页一定会出现，没有静默跳过这一步的机制**——沙盒浏览器已经带着登录态，所以它直接显示带“允许并连接”按钮的确认页，不会跳登录页；智能体必须自己点掉这个按钮。不要停下来要求用户手动授权，也不要只检查当前应用页。会话创建完成后再显示聊天输入框。
5. 直接传 token 给 `BladeClient` 只用于**没有浏览器的场景**（Node 脚本、服务端调用），不是“弹窗授权失败时的备选”。浏览器里授权走不通就去修，不要改用 token 绕过。token 一律从环境变量读，禁止出现在源码、配置文件、前端产物和交付的构建结果里。
6. 模型填 Server 模型目录中的 ID；不要把 LLM 地址或密钥放进浏览器。
7. 持续变化的页面状态用 `session.attachApp({ cli, getContext })` 声明；SDK 在每次发送前执行一次 `getContext`，不要做响应式依赖追踪。用户主动添加到输入框的临时附件仍使用 `session.attach()`，不要混用两种 Context。
8. 业务后端能力优先由开发者提供自己的 Python 或 Linux 可执行 CLI，并使用业务命令名；智能体直接通过 Bash 调用，不得包装为 `blade <业务命令>`。
9. 本任务只使用 `client.hasToken`、`client.auth.login`、`client.models.list`、`client.sessions.create`、`client.sessions.listSessionsPaginated`、`BladeAgent.getChat` 以及 `session.attachApp/attach/listDir/countFiles/downloadFile/dispose`；不要编造 `readFile`、`detach`、`recreate` 等方法。
10. Vue/HTML 必须把 `BladeAgent.getChat(<blade-chat>)` 返回值作为可见 `session`；否则 `attach()` 不会进入输入框，`getContext` 也不会绑定到实际发送消息的会话实例。
11. 只在用户点击下载按钮时调用 `downloadFile()`，不要轮询并反复自动下载。
12. 完成前运行类型检查或构建，确认没有占位函数。
13. `BA_URL` 默认值使用整体提示词给出的访问协议和`当前浏览器 hostname`（盒子部署中就是用户访问 IP），加 Blade Server 端口 `8020`，并把本轮得到的完整地址字面量写入应用。不要复制文档里的占位符，不要用 `location.hostname` 猜测，也不要读取沙盒里的 `BLADE_API_URL`；后者通常是 `host.docker.internal` 或 loopback，只供沙盒命令使用。整体提示词尚未给出 hostname 时明确显示“未配置”，不要猜地址。
14. 设置弹窗必须始终提供“Blade Agent 服务地址”设置，且入口在未配置、未登录、SDK 加载失败时同样可以打开：显示当前 `BA_URL`，允许用户修改为另一台机器上浏览器可访问的 HTTP(S) Server 根地址，并提供“恢复默认”。默认值就是上一条的注入地址；保存覆盖值时使用包含稳定应用 ID 的 localStorage key，避免同源预览的多个应用互相覆盖，然后刷新页面，以新地址重建唯一的 `BladeClient`。存储不可用、覆盖值无效或 SDK 拒绝地址时仍要保留设置 UI。不要把 token、API Key 或其他密钥放进 UI。
15. SDK 必须先就绪、业务代码才能用。优先用同步 `<script src="${BA_URL}/sdk/blade-agent.js"></script>`，放在业务脚本之前。只有地址来自运行时配置、必须动态注入时，才用就绪 Promise（见 [原生 HTML](references/html.md)），业务代码 `await` 它再读 `window.BladeAgent`。禁止 `async` 注入后立刻读 `window.BladeAgent`——SDK 约 1MB，那一刻它必然是 `undefined`。
16. 界面默认按 [默认界面布局](references/layout.md) 实现：左边业务界面、右边对话面板、中间可拖动分割线，对话面板顶部左侧是会话菜单（新建对话 + 历史对话列表），右侧是设置弹窗（服务地址 + 模型）。用户明确要求别的布局时才偏离。历史列表用 `listSessionsPaginated({ solution_id })` 按应用自己的 Solution 过滤；打开历史会话只换 sessionId，并且每次换会话后都要在新的可见 session 上重新 `attachApp`。
17. 配色默认浅色白底，和聊天组件的默认主题一致；不要自己加深色主题、明暗切换开关或跟随系统的配色逻辑，用户明确要求时才做。深色宿主的对齐方式见 [默认界面布局](references/layout.md)。
18. 禁止任何"假装能用"的降级路径。连不上 Agent 时直接把失败原因显示出来（未配置地址 / SDK 加载失败 / 未登录 / 授权被拒 / 会话创建失败），并保留重试入口。不要写"本地规则助手""内置问答""离线兜底"这类分支，也不要静默 catch 后照常渲染——降级会把真实故障伪装成正常，让集成 bug 长期发现不了。
