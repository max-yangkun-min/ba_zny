# 独立上下文反思

本轮独立阅读根目录与 PA 的 `AGENTS.md`、dev Skill、本期 requirements/design，以及 `git diff HEAD`（覆盖 staged 与 unstaged），并追查 PA 登录、SDK 调用、共享桌面 daemon/OAuth 与 CLI 状态输出的调用链。按本次任务约束，只新增本记录，不修改源码、不提交、不重复运行已完成的全量测试。

## 结论

未发现有充分代码证据、需要本轮修复的新增缺陷。现有实现符合“独立 PA 桌面产品，复用已有 Blade 客户端能力”的边界；不建议为了形式统一再增加桌面框架、跨产品设置模型或第二层重连状态机。

## 需求覆盖

本期需求没有 D 编号，按 requirements.md 的 1–8 项核对：

| 需求 | 实现与判断 |
| --- | --- |
| 1：安装、服务配置、登录及既有界面 | 独立 Electron 包加载已部署 PA，复用原聊天、文件、设置页面；没有复制聊天实现或打包本地 PA 服务。NSIS 与 workflow 已接入，Windows 实机效果仍待验收。 |
| 2：当前账号一键配对 | PA 服务按 cookie owner 通过该 owner 的 BladeClient 取得 key；主进程使用独立持久 session 请求固定配对路径，key 不进入 renderer 或 settings.json。 |
| 3：连接状态与重试 | 共享 DaemonManager 依据现有 CLI 的逐行 stderr 输出识别 connected 与 connection error；PA 仅展示产品状态，CLI 拥有网络退避重连。原 Blade 类型和设置消费链同步覆盖新增 connected 状态。 |
| 4：暂停及重启保持 | Connection 先保存 paused 再停止托管进程，启动刷新只恢复同 owner 且未暂停的配对；云端任务没有被联动停止。 |
| 5：设置、托盘、开机启动 | 设置与托盘调用同一 Connection，Windows 登录项带 --background；默认手动启动显示主窗口。Windows 登录项与原生托盘未实机验收。 |
| 6：关闭、退出、卸载、独立 daemon | 关闭主窗口隐藏；退出等待当前队列和 DaemonManager.shutdown；卸载复用 prepare-uninstall 路径。DaemonManager 只持有自建子进程，独立实例冲突沿用 CLI 机制。Windows 卸载与覆盖安装仍待实测。 |
| 7：身份及服务切换 | 登出前 forget，cookie 变化、PA profile 更新和主进程定期刷新确认身份；owner 不同清除配对，服务切换先停旧连接并关闭旧登录弹窗。 |
| 8：浏览器兼容与本机权限边界 | 普通浏览器无桌面状态条；IPC 校验主窗口/设置窗口、顶层 frame 与来源；配置操作仅本地设置页可用；登录/外链弹窗不挂 preload，webview 被阻止。 |

## 模块归属与可维护性

- PA 拥有服务地址、身份配对、暂停持久化与桌面产品 UI；Blade 桌面继续拥有通用 DaemonManager、OAuthNavigation。通过显式包子路径复用并在 main 构建时打包，不复制通用实现，也不依赖 BA 内部 Python 模块。
- 配对接口使用已有 BladeClient 与 PA 全局 Origin/no-store 约束；没有绕开 SDK 鉴权、引入新密钥存储或另一套登录协议。
- main 的操作队列统一托盘、IPC、cookie 与定期刷新入口，Connection 负责少量本机生命周期规则；CLI 继续负责重连。当前规模不需要更多抽象。
- 本地设置是较小的原生 HTML 表单，没有手写复杂弹窗、焦点管理或重做聊天组件。新增字体与样式均本地，不增加正式运行时 CDN 依赖。
- 构建继续复用同一 checkout 的 daemon 与现有图标，新增独立 appId、用户目录、安装产物；云端 PA Docker 忽略桌面目录，未扩大服务镜像职责。

## 验证边界

本轮是静态独立反思，已有测试、构建及 Linux Electron 夹具证据以 tasks.md 为准；没有在此重新执行或将其表述为本轮实测。

**Windows 实机尚未验收。** 安装、覆盖安装、卸载、托盘、登录 Windows 后后台启动、真实部署 PA→BA→OAuth 登录及真实电脑工具调用仍需目标 Windows 环境联调。Linux 夹具与 NSIS 产物证明相关接线和可构建性，不能替代这些验收，也不代表已部署、签名或发版。
