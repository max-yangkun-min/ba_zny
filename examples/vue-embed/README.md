# Blade Agent · Vue 简历助手示例

演示 Vue 3 项目通过 `@blade-hq/agent-vue` 的 `<BladeChat>` 接入 Blade Agent，并把开发者内置的 Solution 与 Skill 文本文件作为应用资产装载。页面不会先创建普通会话，而是声明完整简历助手后使用 `resume-writer` 角色创建会话。

## 运行

1. 启动 Blade 后端（默认 8020）。`<BladeChat>` 会从 `VITE_BA_URL` 指向的同一后端懒加载 `/sdk/blade-agent.js`。
2. 在本目录运行：

```bash
pnpm install
pnpm dev
```

3. 打开页面并点击“登录并开始制作简历”；页面随后准备 Solution 并进入简历制作会话。

## 内置资产

`src/resume-assets.ts` 使用 `{ path, content }[]` 声明：

- `solution.yaml`
- `roles/resume-writer/role.yaml`
- `roles/resume-writer/AGENTS.md.j2`
- `skills/resume-writing/SKILL.md`

这些文本是应用源码的一部分，不是让最终用户选择或上传的文件。接入代码不需要制作或上传 ZIP。

## 验证点

- 会话的 `solution_id` 是 `resume-assistant`，业务角色是 `resume-writer`
- 对话只围绕真实经历梳理和简历制作，不虚构信息
- “添加求职目标”把页面 Context 放入聊天输入框
- 页面递归统计工作区文件数
- 智能体生成 `输出/简历.md` 后，“下载简历”按钮可把文件保存到浏览器本地
- 切换模型时使用同一份 Solution 声明创建新的简历会话
- 顶部状态用 `useAgentSession` 读会话快照，助手回复时显示「助手正在回复…」
- 写简历文件的工具卡换成自定义 Vue 组件 `ResumeFileCard.vue`（`defineMountRenderer`），组件的 scoped 样式直接生效；其余工具卡保持默认

`@blade-hq/agent-vue` 以源码链接进来，`vite.config.ts` 用 `resolve.dedupe` 保证只有一份 Vue 运行时。
