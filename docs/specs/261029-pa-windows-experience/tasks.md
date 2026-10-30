# 交付与最终验收矩阵

| 切片 | 决策 | 实现/验证 |
| --- | --- | --- |
| Windows 来源、账号隔离与默认聊天 | D-01/02 | 宿主系统信息、snapshot Context、按来源命令继承；覆盖目录故障、重名、跨账号、普通聊天、历史/并发重试 |
| 电脑操作与布局 | D-03/04 | 角色/skill 反馈与核实要求、空聊天提示、固定标题栏与响应式布局；停止 API 按权限和执行 ID 校验；单独停止/位置入口已移除 |
| 浏览器插件准备与安装引导 | D-05/06 | 自动准备、独立目录、实际连接检查、分步引导、浏览器专属扩展页打开与焦点验证 |
| 更新入口与数据保留 | D-07/08 | 左侧竖栏、后台下载/缓存校验、原生确认、来源验证、退出队列及保留数据测试 |

## 已有 Windows 证据

开发机通过 PA 真实发送 API 完成计算器 12×34，独立 Windows UI Automation 复核显示 408；随后同一来源明确调用沙盒目标，得到独立 Linux 工作区结果。记录不提交真实机器名、运行 ID 或私人目录内容。

Windows 实机验证了浏览器专属扩展页打开；隔离 Electron 验证了原生更新 IPC/退出流程。更新测试模拟安装器启动，并检查保留数据与安装配置；不声称已完成真实覆盖安装或插件实际加载登录。

## 仍需人工验收

- [ ] 真实 Windows 桌面 UI 连续发起任务、自然语言要求停止并确认任务终止。
- [ ] 首次浏览器插件实际加载、同账号登录、真实连接状态切换。
- [ ] 多显示器真实 DPI 切换、其他实体电脑实际操作。
- [ ] 正式安装包的真实覆盖升级与用户既有数据保留。

本地自动化检查命令、结果与 CI 以 PR 正文记录的最终提交为准；历史原型截图不替代最终界面验证。

## 可复跑的页面/原生检查

先构建 PA 与桌面入口，再从 desktop 包执行：

```text
pnpm --dir web --filter @agent/personal-agent build
pnpm --dir web --filter @agent/personal-agent-desktop build
pnpm --dir web --filter @agent/personal-agent-desktop exec electron tests/windows-ui.cjs
pnpm --dir web --filter @agent/personal-agent-desktop exec electron tests/update-confirmation.cjs --later
pnpm --dir web --filter @agent/personal-agent-desktop exec electron tests/update-confirmation.cjs --install
```

这些脚本使用隔离数据目录和服务夹具，不操作现有用户客户端；更新检查模拟安装启动。若运行环境设置了 ELECTRON_RUN_AS_NODE，应先清除该环境变量。最终页面检查覆盖普通 Windows/网页消息不发送隐藏显式目标、真实来源字段、空聊天引导、已删除入口、main 产物侧栏以及 Windows 标题栏边界。
