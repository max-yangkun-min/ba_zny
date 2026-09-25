# 前端重构基线

由 `web/e2e-baseline/` 生成（做法、环境变量、对比方式见那里的 README），供 #3057 各子项 PR 对比。

| 内容 | 位置 |
| --- | --- |
| 请求基线（S1–S6，S5/S6 为软件工厂场景，#3063 补录） | `requests-baseline.json`、`requests-baseline.md` |
| 收尾请求记录（全部子项合并后，main `1954d69be`） | `requests-final.json`、`requests-final.md`；与重构前的对比见 `../summary.md` |
| 截图基线 | `screenshots/`：首页、聊天页、设置各页签、技能页、知识库页、软件工厂七个页面（#3063 补拍，合成账号下的合成项目）、`<blade-chat>` 示例页，每页浅色 / 深色 / 390px |
| 录制样本 | `web/packages/agent-client/tests/fixtures/chat-consistency/recorded/s4-plan-tool-ask.json`（用普通权限的合成账号录制） |

录制环境：产品代码同 main `54693c4ed`，box 后端 `2610.0.1`，用定型后的录制器一次完整运行录制（每个场景来源里带 `recordsNoQuery: true`）。box 的 `GET /api/config/public` 一直返回 503（环境噪音，已记在每个场景的来源里）。

## 已知缺口

- **插件侧栏没有自动截图**，手动步骤见 `web/e2e-baseline/README.md`。
