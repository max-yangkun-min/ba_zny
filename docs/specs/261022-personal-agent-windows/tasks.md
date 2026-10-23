# 实施与验收

- [x] PA 配对接口与独立桌面外壳，复用现有 daemon/OAuth 能力。
- [x] PA 桌面入口、登录接线、本机连接设置及托盘/开机启动。
- [x] Windows 打包、CI、使用说明和相关测试。
- [x] 优化首次连接步骤、真实登录状态、连接状态卡片、暂停/恢复主按钮、服务地址折叠、开机启动开关及聊天顶部状态条。
- [x] 已创建 PR [#3888](https://github.com/blade-hq/blade-agent/pull/3888)，关联 #3885；独立审查与反思已归档，覆盖安装误清理开机启动问题已修复。
- [ ] 当前 head 的线上 review/CI（持续跟进，以 PR checks 和 review 为最终记录）。

## 本地证据

| 场景 | 验证 | 结果 |
| --- | --- | --- |
| PA 配对与现有业务回归 | `pnpm --filter @agent/personal-agent test` | 174 项通过；新接口覆盖未登录、跨来源、owner 隔离、BA 失败与不缓存凭据 |
| 桌面身份/暂停/服务切换/导航 | `pnpm --filter @agent/personal-agent-desktop test` | 9 项通过 |
| 共享 Blade daemon 与原桌面行为 | `pnpm --filter @agent/desktop test` | 51 项通过 |
| PA + SDK 生产构建 | `pnpm --filter @agent/personal-agent... build` | 通过 |
| 两个桌面客户端构建与类型检查 | 对应 `build` / `typecheck` | 通过 |
| 全工作区类型检查 | 提交钩子 `pnpm -r typecheck` | 通过 |
| 云端 PA 镜像仍可独立构建 | `docker build -f apps/personal-agent/Dockerfile -t personal-agent:desktop-validation .` | 通过；桌面源码与依赖不进入服务镜像 |
| Windows 安装包 | Windows/amd64 Go daemon 交叉编译 + `pnpm --filter @agent/personal-agent-desktop run pack` | 生成未签名 NSIS 安装包；打包不等于 Windows 实机验收 |
| Electron 主进程真实调用 | Linux Xvfb + Electron 33，通过 CDP 操作独立临时 profile 和本地服务/daemon 夹具 | Cookie 携带、Origin、配对、状态反馈、暂停/恢复/取消、远端配置操作拒绝、登录弹窗无 preload 均通过；夹具不代表真实 BA 后端 |
| UI 真实点击与进程重启 | Electron 设置页点击恢复→暂停，退出后重启 | 按钮和状态联动通过；持久 PA cookie 下暂停保持，不重启 daemon |
| UI 检视 | `/root/artifacts/personal-agent-windows/settings-connected.png` 与 `settings-paused.png` | 本机可查看；未嵌入产品或使用外部字体/CDN |

## 尚未验收的边界

Windows 安装/覆盖安装/卸载、原生托盘、Windows 登录项与开机启动、真实已部署 PA→BA→OAuth 登录及真实电脑工具调用，需要 Windows 实机与目标部署联调。当前没有执行线上部署、签名、自动更新或正式发版。应用需要目标 PA 服务同步包含本 PR 的配对接口；旧服务会显示明确的版本/连接提示。

## 线上验证跟进

首轮 Windows CI 发现桌面 Vitest 向上加载 PA Web 的 Vite 配置，精简安装缺少 Web 依赖时失败。已添加桌面独立 `vitest.config.ts`，9 项测试及类型检查通过；线上 Windows 打包重新验证。其余首轮 PA 独立镜像、主 CI、SDK 兼容性与端到端检查均通过。当前 head 的最终状态以 PR 为准。

## 2026-10-23 连接复查与 PA 品牌补充

- 配对与后台刷新共用身份检查，修复配对重试时账号已过期/身份请求失败但旧 daemon 仍运行的问题；新增两项回归测试，覆盖失败后重试。
- 程序、托盘、设置页和 NSIS 安装/卸载统一使用现有 PA 待机头像，ICO 包含 16–256 像素的九种尺寸；安装向导使用 PA 专属侧栏。关闭签名仍保留 EXE 图标与元数据编辑。
- 本轮 PA 桌面 11 项、共享 Blade 桌面 51 项及 PA 配对接口测试通过，桌面类型检查与构建通过。
- 重新运行 Linux Xvfb 中真实 Electron 夹具验证，配对/已连接状态、暂停、恢复、取消配对、远端修改服务拒绝均通过；设置页头像已截图检视。
- Windows/amd64 daemon 交叉编译与未签名 NSIS 打包通过。Windows 实机及真实部署联调仍按上文待验收边界保留，不以本轮夹具代替。
