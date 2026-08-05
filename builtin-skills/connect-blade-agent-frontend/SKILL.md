---
name: connect-blade-agent-frontend
description: 当 React、Vue 或原生 HTML 应用需要 AI 功能、AI 助手、智能问答、智能体能力，或明确要求连接 Blade Agent 时使用。通过 Agent SDK 接入对话、页面上下文、开发者自有业务 CLI、Skill/Solution 和文件能力。
metadata:
  blade_builtin: true
---

# 连接 Blade Agent 前端

用户不需要先知道 Blade Agent。当用户说“增加 AI 功能”“加一个 AI 助手”“做智能问答”或“增加智能体能力”时，就使用本 Skill 把应用连接到 Blade Agent；不要等用户明确说出 BA，也不要在前端另接一套模型 API 重做智能体运行时。

**弱模型执行约束：** 不要使用会污染路径的 read/write 工具；先 `cd` 到项目目录，再用 shell heredoc 写字面量相对路径并读回核对。

先记住当前 `SKILL.md` 所在目录是 `<skill_dir>`。所有链接都相对它：React 只读 `<skill_dir>/references/react.md`，Vue 只读 `<skill_dir>/references/vue.md`，HTML 只读 `<skill_dir>/references/html.md`；然后读 `<skill_dir>/references/operations.md`。这两份文档已经完整，不要再去 Pi、npm、`assets` 或其他目录拼装示例。

## 安装

- 联网：React/Vue 从 NPM 安装 `@blade-hq/agent-client`；React 再安装 `@blade-hq/agent-react`。
- 断网：React/Vue 读取 `${BA_URL}/sdk/npm/manifest.json` 并安装其中的 tgz。Vue/HTML 的聊天 UI 加载 `${BA_URL}/sdk/blade-agent.js`。
- Git Release Tag 同时决定镜像和 SDK 包版本；Server ≥1.1.1 要求 SDK ≥1.1.1，未声明版本的旧 SDK 会被拒绝。

## 规则

1. `BA_URL` 指向 Server 根地址，不带 `/api`；一个地址只创建一个 `BladeClient`。
2. 用 `client.sessions.create({ solution, skills, config })` 声明完整会话；不要手写 Solution/Skill 上传顺序或后端蛇形字段。
3. Solution 和 Skill 都用 `{ path, content }[]` 声明并随应用交付；不要制作 ZIP，也不要给最终用户显示“上传 Skill/Solution”。
4. 沙盒内测试登录必须自动闭环：智能体可以且应当替用户点击应用的登录/连接入口；`client.auth.login()` 会打开独立授权 tab/popup，立即列出浏览器标签页，进入 `${BA_URL}/api/auth/sdk/authorize`，点击“允许并连接”，等授权页关闭后回到应用继续验证。不要停下来要求用户手动授权，也不要只检查当前应用页。会话创建完成后再显示聊天输入框。
5. 模型填 Server 模型目录中的 ID；不要把 LLM 地址或密钥放进浏览器。
6. 持续变化的页面状态用 `session.attachApp({ cli, getContext })` 声明；SDK 在每次发送前执行一次 `getContext`，不要做响应式依赖追踪。用户主动添加到输入框的临时附件仍使用 `session.attach()`，不要混用两种 Context。
7. 业务后端能力优先由开发者提供自己的 Python 或 Linux 可执行 CLI，并使用业务命令名；智能体直接通过 Bash 调用，不得包装为 `blade <业务命令>`。
8. 本任务只使用 `client.hasToken`、`client.auth.login`、`client.models.list`、`client.sessions.create`、`BladeAgent.getChat` 以及 `session.attachApp/attach/listDir/countFiles/downloadFile/dispose`；不要编造 `readFile`、`detach`、`recreate` 等方法。
9. Vue/HTML 必须把 `BladeAgent.getChat(<blade-chat>)` 返回值作为可见 `session`；否则 `attach()` 不会进入输入框，`getContext` 也不会绑定到实际发送消息的会话实例。
10. 只在用户点击下载按钮时调用 `downloadFile()`，不要轮询并反复自动下载。
11. 完成前运行类型检查或构建，确认没有占位函数。
12. `BA_URL` 必须是**最终用户浏览器**能打开的地址。沙盒里的 `BLADE_API_URL` 通常是 `http://host.docker.internal:8020` 或 `127.0.0.1`，那只是沙盒内部地址，写进前端会让登录授权页在用户电脑上打不开。取应用自身访问地址的主机名 + Blade Server 端口，或在浏览器里按 `location.hostname` 推导；绝不把 `host.docker.internal`、`localhost`、`127.0.0.1` 交给用户浏览器。
13. SDK 必须先就绪、业务代码才能用。优先用同步 `<script src="${BA_URL}/sdk/blade-agent.js"></script>`，放在业务脚本之前。只有地址来自运行时配置、必须动态注入时，才用就绪 Promise（见 [原生 HTML](references/html.md)），业务代码 `await` 它再读 `window.BladeAgent`。禁止 `async` 注入后立刻读 `window.BladeAgent`——SDK 约 1MB，那一刻它必然是 `undefined`。
14. 禁止任何"假装能用"的降级路径。连不上 Agent 时直接把失败原因显示出来（未配置地址 / SDK 加载失败 / 未登录 / 授权被拒 / 会话创建失败），并保留重试入口。不要写"本地规则助手""内置问答""离线兜底"这类分支，也不要静默 catch 后照常渲染——降级会把真实故障伪装成正常，让集成 bug 长期发现不了。
