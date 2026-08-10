# 模式二示例：SDK 接前端

浏览器**直接**连 Blade，对话界面用 SDK 现成的 `ChatView`。左边订单列表，右边助手面板。

这一模式值钱的是双向联动：

- **智能体看得见页面**：选中一单点"把这一单加进对话"，不用再复述订单号。
- **智能体能操作页面**：它发一条 `order.focus` 指令，列表就选中并滚到那一单。

## 跑起来

```bash
# 版本必须跟服务端对齐，不要用 ^ 或 latest
curl -s <BA_URL>/api/version
# 把 package.json 里两处 <版本> 替换成上一步的号
pnpm install
pnpm dev
```

打开页面，右边填 Blade Agent 服务地址并保存，点"连接助手"，走完授权弹窗就能聊。

## `src/blade.ts` 是最小版，正式项目要换掉

本模板只写聊天接线。`src/blade.ts` 只做到"能改地址、能连上"，**正式项目要用
`connect-blade-agent-frontend` 的 `references/react.md` 那一版替换掉**——地址校验、存储不可用
时的降级、无效地址的提示文案都在那份里。同样地，授权闭环、模型选择、页面上下文
（`attachApp`）也都以那份技能为准，本目录不复制一份，否则两边迟早各自漂移。

## 两条最容易翻车的

- **两个包都要装**：`@blade-hq/agent-client` 和 `@blade-hq/agent-react`。只装 `agent-react`
  在 pnpm 下直接报错。
- **必须引一份样式**（`@blade-hq/agent-react/style.full.css`）。不引不会报错，只是工具卡片和
  思考块塌成没有排版的裸 HTML，看上去像是 SDK 坏了。
- **`attach()` 的附件要自己验一眼**。实测把订单 `attach` 进去之后，ChatView 里没有出现附件条
  （仓库 README 说它需要渲染层，ChatView 就是那一层）。接的时候先确认你这版 SDK 能显示；
  显示不出来就先用 `insertText()` 把内容写进输入框，别留一个点了没反应的按钮。
- **装包优先走 `${BA_URL}/sdk/npm/manifest.json` 里的 tgz**，那是跟本机 Server 配套的包。
  NPM 上同版本号的包可能落后：实测 npm 的 `@blade-hq/agent-react@1.1.1` 没有导出
  `style.full.css`，照上面那行写会直接构建失败（`Missing "./style.full.css" specifier`）。
