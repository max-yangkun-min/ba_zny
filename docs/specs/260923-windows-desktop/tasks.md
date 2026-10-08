# 实施计划

- [x] 1. Electron 窗口、本地设置、默认地址与服务器切换、现有 Web 登录导航
  - 新建 `web/apps/desktop/`，纳入 `web/pnpm-workspace.yaml` 的 `apps/*`
  - 主进程：窗口、托盘、单实例、默认地址 `https://agent.bladeai.com.cn`、可修改并持久化
  - 服务器不可达展示本地失败页（重试 / 改地址）；切换服务器先停旧连接
  - 安全基线：`nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`；IPC 校验 sender frame 与 origin
  - 验证普通 Web（浏览器打开）行为不变
  - _需求：需求 1、需求 3_

- [x] 2. 身份桥接、密钥复用/原子创建、daemon 托管生命周期、冲突与升级所有权
  - 内置 Web 专用 desktop bridge adapter，接入 `auth-store.ts` 的 `finishAuth` / `finishCookieHydration` / `logout`
  - 后端：daemon key 窄 get-or-create（原子、并发复用已有值，不轮换）；`list_instances` 已返回 key
  - daemon 托管：前台启动子进程（不用 `-d`）；新增 owner/managed 语义贯通 `claimClientSingleton` 冲突检查、记录、停止、升级
  - 托管实例拒绝原地自升级（`upgrade_rpc.go` / `upgrade_windows.go` + 服务端入口），提示走客户端安装包
  - 接通真实远程机器能力；验证普通任务仍用沙盒
  - _需求：需求 2、需求 3、需求 5_

- [x] 3. 插件包准备、固定目录安全更新、Chrome/Edge 安装及更新引导、实际连接/生效反馈
  - 从 `download_extension`（`/api/browser/extension.zip`）取得发布包，准备至 `%LOCALAPPDATA%\Blade\browser-extension`
  - staging 解压 + 路径穿越/目录外写入校验 + manifest 与入口校验后提交；失败保留旧包
  - 引导 Chrome/Edge 扩展管理页、开发者模式、加载目录；提供打开文件夹 / 复制路径
  - 区分「文件已准备」「插件已连接」「更新已生效」；必要时补最小扩展构建标识上报
  - 切换服务器后明确提示修改插件服务器并重新登录
  - _需求：需求 4_

- [x] 4. Windows 安装包和 CI、覆盖升级/卸载、整体验收与证据归档
  - Windows x64 安装包含 Electron 与 Go daemon；安装不依赖公网运行时
  - 覆盖升级保留服务器设置与插件路径；卸载移除客户端拥有的进程/启动项，不删用户文件与独立 CLI
  - 新增桌面构建工作流，与 Web/镜像发布解耦；避免普通 Web 构建生成安装包
  - 端到端接线验收 + 证据回填（含 Windows 真机/虚拟机验收；缺环境记录阻塞项）
  - _需求：需求 5，及全部准出场景_

## 准出标准

以下全部验收后才能标记完成；Computer use 不在准出范围。Windows 构建成功、Mac 开发运行成功或 mock 测试通过都不能代替 Windows 实际验收。

| 场景 | 必须观察到的结果 | 证据要求 |
| --- | --- | --- |
| 干净 Windows 安装 | 无需手工安装 Node/Go；启动进入默认地址，可修改并在重启后保留 | Windows 版本/架构、安装包标识、操作记录 |
| 登录与恢复 | token 和 cookie/SSO 两条身份路径均在确认身份后自动连接；仅缓存用户信息时不连接 | 真实登录记录、服务器实例状态 |
| 密钥已有/不存在 | 已有 key 不轮换、其他机器不断线；首次创建并发不会互相轮换 | 针对性回归 + 两台实例/连接记录 |
| 本机与沙盒同时成立 | 本机作为远程机器可被调用；普通新会话的命令/文件仍在沙盒 | 同一轮真实端到端证据，标明会话 runtime 和远程调用结果 |
| 刷新与重复启动 | 一个客户端实例、一个受管 daemon，无重复登记 | 进程和服务端实例记录 |
| 切换服务器/退出账号 | 旧连接停止，旧异步结果不能恢复；新服务器身份不混用 | 两服务器或两账号操作记录，针对性回归 |
| 断网与主动断开 | 网络恢复能重连；主动断开不会被刷新/重连覆盖 | 真实操作记录 |
| 独立 daemon 已存在 | 不杀已有实例、不重复连接，退出客户端不影响它 | 进程归属与在线记录 |
| 关窗/退出/崩溃 | 关窗留托盘；完整退出与异常退出均无受管孤儿连接；任务执行中停止语义明确 | Windows 进程及服务端断线记录 |
| 插件首次安装 | Chrome 和 Edge 可按引导从固定目录加载并连接当前服务器 | 两种浏览器版本和操作录像/截图 |
| 插件更新及失败 | 路径不变；重新加载后新包标识可核验；损坏包/下载失败保留旧包 | 更新前后标识、失败恢复记录；路径穿越回归 |
| 插件服务器切换 | 已保存配置不会被误报为已同步；用户完成切换登录后连接正确服务器 | 真实浏览器操作记录 |
| 覆盖升级/卸载 | 自己的进程正常处理；配置/插件路径保留；不破坏独立 CLI 或用户文件 | 两个构建的覆盖升级与卸载记录 |
| 无公网的内网部署 | 安装不下载公网运行时；内网 Web、daemon、内网插件包流程可用 | 禁公网环境记录，认证服务同样在可达内网 |
| 桥接边界 | 外部页面、iframe、旧服务器不能执行本机桥接；凭据不出现在日志/URL | 针对性安全回归与人工检查 |
| Web/SDK/扩展回归 | 原有 Web 登录、聊天流式与历史不变；不新增 SDK 版本校验、首屏重依赖或扩展构建错误 | 相关 lint/typecheck、生产 Web 构建、关键场景记录 |

## 实现者回填证据

| 约定/场景 | 实现位置与 commit | 命令/测试/实际操作证据 | 结果与未覆盖项 |
| --- | --- | --- | --- |
| 子任务 1（Electron 壳/设置/导航） | `web/apps/desktop/` `d8c1676d` | `tsc -p tsconfig.test.json --noEmit`、`biome check`、electron 冒烟启动；Windows 真机启动进入默认地址、改地址重启后保留 | 通过；单实例/托盘/离线页已 Windows 真机验收 |
| 子任务 2（身份桥接/key/daemon 托管/升级所有权） | `server/` `builtin/clis/` `web/apps/desktop` `web/apps/web` `b2656107` | `test_daemon_key_ensure`(6) + daemon 45 测试、ruff、tsc、biome、auth-store 单测；Windows 真机登录后本机在线 | 通过；真实 daemon 端到端已 Windows 真机验收 |
| 子任务 3（插件安全解压/构建标识） | `web/apps/desktop` `server/browser` `browser-extension` `7eb06bf6` `2971228f` | 10 个 vitest + 4 个打包 pytest、扩展 typecheck、ruff/tsc/biome；Windows 真机 Chrome/Edge 加载并连接当前服务器 | 通过；Chrome/Edge 实际加载与「已生效」端到端已 Windows 真机验收 |
| 子任务 4（Windows 安装包/CI） | `.github/workflows/desktop-windows.yml` `electron-builder.yml` `build-installer.mjs`（本 commit） | electron-builder `--dir` 干跑产出 win-unpacked、daemon 进 resources/daemon；Windows 真机安装/覆盖升级/卸载 | 配置可解析、签名已显式关闭；覆盖升级/卸载已 Windows 真机验收 |
| I1–I5 与各准出场景 | 见上四行 | Windows 真机验收记录见 PR #3214 | 准出场景已 Windows 真机验收；安装包未正式签名（内部试用包） |

PR 正文写明本期非目标并用 `Closes #2953` 关联；只有全部准出完成才关闭。若部分实现，使用 `Related to #2953` 并保留未完成项。提交前说明新增 fallback、默认值或限制是否改变本文约定。

> 本期已完成 Windows 真机验收，准出场景均已覆盖；安装包尚未正式签名（内部试用包），PR 用 `Related to #2953`，不关闭 issue，签名与正式发行证据在交付记录中补齐。
