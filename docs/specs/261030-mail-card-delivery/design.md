# 邮箱连接卡片自动接入助手消息（T8）

QQ / 网易邮箱连接成功后，PA 用户仍需手动接入助手消息，遗漏时新邮件无法送达助手。本次在共享 `ManagedConnection` 中完成连接后的接入，并整理设置界面。

## 行为与边界

- `ba/internal/host/managedconnectors/managed.go` 的 `credentials` 成功分支已设置 `Enabled=true`，前端不重复调用 `finish`。
- 每次凭据提交成功，宿主开启 `bindDelivery`、订阅未暂停且未绑定时，使用此次返回的 `connection_id` 调用 `bind`。重连也遵循此规则，不复用旧标识。
- 整个提交沿用 `busy`。绑定的异常或业务错误只提示接入未完成，保留成功连接与手动重试入口；暂停的订阅尊重用户选择。自动接入失败时暂不触发宿主 `onChanged`（PA 会据此自动续跑任务并关闭弹窗），重试成功后再通知；用户关闭窗口仍按宿主现有逻辑刷新权威状态。
- PA 设置页与对话卡片都开启 `bindDelivery`；内置 Web 经 `AccountConnectors` 消费共享组件且未开启此选项，不新增消息订阅。
- 顶部展示品牌、连接状态与邮箱；表单提供授权码步骤和重新连接取消；助手消息独立成区，使用明确按钮；次要操作与移除操作分层。颜色使用主题 token，PA 扫描共享 UI 组件并避免旧段落样式覆盖。

不修改 SW、BA 后端协议、飞书界面、聊天事件或历史投影。没有新增依赖、状态机或版本兼容规则。

## 验证

共享组件测试覆盖自动绑定、新标识重连、接入失败可重试、暂停与关闭自动接入、加载及卸载；PA 宿主测试覆盖设置和对话入口。执行 Web workspace 类型检查与 lint、agent-react / PA 测试、内置 Web / PA 生产构建，并检查窄屏及明暗主题渲染。真实邮箱收信和 SW 推送需有实际账号的环境验证，不由前端 mock 测试替代。

## 本次验收记录

以下命令均从 `web/` 执行：

| 命令 | 结果 |
| --- | --- |
| `pnpm -r typecheck` | 全部通过 |
| `pnpm lint` | 0 error，20 条既有 warning；本次修改的共享组件与测试单独 lint 无诊断 |
| `pnpm --filter @blade-hq/agent-react test` | 925 通过，21 跳过（性能/基线记录测试） |
| `pnpm --filter @agent/personal-agent test` | 350 通过 |
| `pnpm --filter @agent/web build` | 通过，有大 chunk 提示 |
| `pnpm --filter @agent/personal-agent build` | 通过，有大 chunk 提示 |

本机 Chrome 通过临时 Playwright 渲染夹具加载真实宿主及生产 CSS，服务端数据使用 mock：360px 下，PA 设置页/对话卡片的未连接、已连接、暂停状态，加上内置 Web 明暗主题的未连接/已连接状态，共 10 种场景，无横向溢出、无页面脚本异常；已查看截图与移除确认框。夹具与截图仅在临时目录，不进入产品。

未验证：真实邮箱授权、SW 新邮件推送到 PA 的端到端投递。本次不发布、不部署、不 push、不创建 PR。
