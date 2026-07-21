# Blade Agent · Vue 接入示例

演示 Vue 3 项目通过 `<blade-chat>` 自定义元素接入 Blade Agent：不装任何 Blade 的 npm 包，SDK 来自后端托管的单文件 `blade-agent.js`。

## 运行

1. 启动 Blade 后端（8020）与前端 dev server（5927）——`blade-agent.js` 由前端托管在 `/sdk/blade-agent.js`。
2. 本目录：

```bash
pnpm install
pnpm dev
```

3. 打开页面：未登录会先看到登录引导（弹窗授权）；登录后自动创建会话即可对话。

## 验证点

- 基本对话（流式回复）
- 「附加一个点位到输入框」按钮 → 输入框出现附件（页面 → 智能体）
- 对智能体说「请通过 bridge 下发 map.highlight 指令」（需相应技能）→ 页面「收到的智能体指令」区域出现数据（智能体 → 页面）
- 「卸载组件 / 重新挂载」→ 重挂后接续同一会话，不重复建会话

要点只有两处：vite 配置里把 `blade-chat` 声明为自定义元素；`index.html` 引入 `blade-agent.js`。其余与普通 Vue 项目无异。
