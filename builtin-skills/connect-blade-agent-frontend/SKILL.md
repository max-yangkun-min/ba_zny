---
name: connect-blade-agent-frontend
description: 使用 Agent SDK 构建连接 Blade Agent 的 React、Vue 或原生 HTML 应用，支持对话、自定义 Skill/Solution、模型、文件计数、Context 和文件下载。
metadata:
  blade_builtin: true
---

# 连接 Blade Agent 前端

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
4. 登录必须由用户点击触发。会话创建完成后再显示聊天输入框。
5. 模型填 Server 模型目录中的 ID；不要把 LLM 地址或密钥放进浏览器。
6. Context 必须来自输入框并由用户点击后用 `session.attach()` 添加；禁止在会话就绪时自动添加空值或示例值。递归统计文件；显示加载态和错误。
7. 本任务只使用 `client.hasToken`、`client.auth.login`、`client.models.list`、`client.sessions.create`、`BladeAgent.getChat` 以及 `session.attach/listDir/countFiles/downloadFile/dispose`；不要编造 `readFile`、`detach`、`recreate` 等方法。
8. Vue/HTML 必须把 `BladeAgent.getChat(<blade-chat>)` 返回值作为可见 `session`；否则 `attach()` 不会进入输入框。
9. 只在用户点击下载按钮时调用 `downloadFile()`，不要轮询并反复自动下载。
10. 完成前运行类型检查或构建，确认没有占位函数。
