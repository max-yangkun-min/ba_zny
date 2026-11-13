# PA 桌面客户端

`desktop/` 是连接**已部署 PA 服务**的独立 Windows x64 客户端，保留本应用聊天 UI；本机不运行 PA 服务、不保存 PA 云端业务数据库。与 Blade 客户端使用独立安装目录、cookie 与设置。服务端也需更新到包含 `/api/desktop/config` 与 `/api/desktop/pair` 的版本。

桌面登录在系统默认浏览器完成，授权后通过本机回调返回客户端，客户端独立保存登录态；登录等待期间可取消并重试。

安装 `Personal-Agent-<版本>-x64-Setup.exe` 后客户端直接打开默认 PA 服务页面；首次登录 Blade 账号后自动完成本机配对，无需点击连接、复制命令或密钥。默认自动检查并下载更新，首次运行时默认注册 Windows 登录启动；登录 Windows 后客户端只在托盘后台运行，不打断当前工作。

Windows 包随附本机桌面操作工具，配对后可从对话要求操作本机应用。工具需要运行在已登录、未锁定的交互桌面；聊天页显示“已安装”只表示程序存在，实际操作前仍需检查应用、权限与窗口状态。工作方法由共享 remote-computers Skill 提供，窗口焦点、WPS 多进程对话框和保持按键等限制见[本轮验证记录](../../../docs/specs/261110-agent-desktop-integration/validation.md)。

在「客户端设置」中仍可修改 PA 服务地址、暂停本机连接，或关闭自动更新、自动连接和开机启动；这些偏好会保留。关闭窗口只收起界面；从托盘选择「退出」才退出客户端并停止其托管连接。

Windows 默认在后台检查并下载安装包，下载完成后在左侧竖栏突出“更新”入口，不主动弹窗。点击竖栏更新或设置页安装按钮后才询问是否立即更新，提示助手、聊天记录和已有工作原样保留，并说明本机连接会短暂断开。选择“稍后”、关闭提示或正常退出都不会安装；下载包保留，下次根据官方版本信息复核大小与 SHA256，匹配时直接复用。只有确认“立即更新”才退出客户端并启动安装程序。

输入区不显示“操作位置”选择器、电脑操作示例按钮或停止按钮。消息自动携带来源电脑，未由调用方显式指定操作位置时，助手结合用户自然语言判断目标；电脑目录暂时不可用也不阻断普通聊天。电脑操作仍会反馈进展。

消息通过公开 SDK 的 snapshot Context 附件携带来源，委派和追加沿实际调用来源命令继承。调用方显式传入可选 `operationTarget` 时，PA 在当前账号电脑目录核实目标，与消息同事务保存目标快照；发送重试不能改变已接受消息的位置，离线或未核实时不改选其他电脑。普通客户端不自动提交显式目标，不把沙盒应用当作 Windows 本机应用；智能体运行位置仍固定在沙盒。设计见 [操作位置](../../../docs/specs/261029-pa-operation-target/design.md)。

“设置 → 浏览器”沿用 Blade Agent 的插件流程：登录后静默准备官方插件，分别显示文件准备情况与当前账号真实连接状态；文件就绪不表示浏览器已连接，检查失败也不保留旧的绿色确认。已知连接构建与本地不同才提示重新加载。Windows 提供复制目录、打开目录与 Chrome/Edge 扩展管理页入口。连接后收起首次安装步骤，准备目录与 Blade 桌面独立；切换服务器需在插件设置中改地址并重新登录，不覆盖已有插件登录状态。实现决策见 [Windows 三阶段体验](../../../docs/specs/261029-pa-windows-experience/design.md)。

退出 PA 登录或切换账号/服务时清理本机配对。独立 CLI 启动的连接不会被接管；客户端提示冲突时，先手动关闭独立连接再重试。卸载删除程序和开机启动项，保留用户设置及文件，不删除云端数据。

构建（仓库 `web/`）：

```sh
pnpm --filter @agent/personal-agent-desktop... install --frozen-lockfile
pnpm --filter @agent/personal-agent-desktop test
pnpm --filter @agent/personal-agent-desktop build
# 先从同一 checkout 构建 Windows daemon；或设置 BLADE_DAEMON_BIN 指向它
# 在 builtin/clis/blade-cli 目录：CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -o dist/blade.exe .
pnpm --filter @agent/personal-agent-desktop run pack
```

Windows 打包会通过[共享准备脚本](../../../web/apps/desktop/scripts/prepare-agent-desktop.mjs)下载并核对固定的 agent-desktop 归档，再随包分发，客户端运行时无需下载。构建环境无法访问下载源时，可设置 `AGENT_DESKTOP_BIN` 指向已自行核验的 Windows 二进制；工具缺失或默认归档哈希不匹配会使构建失败。

产物在 `desktop/release/`；`desktop-windows` workflow 生成两个独立版本的 Windows 包及可发布 bundle。PA Windows 版本维护在 `desktop/package.json`，启动时并每 5 分钟从 `https://dl.bladeai.com.cn/api/pa/windows-x64/latest.json` 检查一次，后台下载并校验大小与 SHA-256；下载完成后在左侧栏显示升级标志，用户点击并确认后才安装。发布步骤见[客户端分发](../../../scripts/client-distribution/README.md)。当前为未签名内部试用包，Windows 真机验收继续见[验收记录](../../../docs/specs/261022-personal-agent-windows/tasks.md)。

### macOS ARM64 签名试用包

在 Apple Silicon Mac 的已登录桌面会话中，从同一 checkout 构建 daemon：

```sh
# builtin/clis/blade-cli/，保留 CoreGraphics 窗口能力
CGO_ENABLED=1 GOOS=darwin GOARCH=arm64 go build -trimpath -ldflags '-s -w' -o dist/blade .
# 仓库 web/
pnpm --filter @agent/personal-agent-desktop run pack --mac
pnpm --filter @agent/desktop run pack --mac
```

`pack --mac` 要求钥匙串中存在可用 Developer ID，签名 Electron、Helper、内置 daemon 和 DMG；无有效身份则失败。产物分别在各产品的 `release/`。当前 macOS 试用包不提供开机启动和安装包自动更新，通过[中央下载页](https://dl.bladeai.com.cn/)手动下载安装；公证状态以实际验证为准。后台会话可能看不到交互终端可用的身份，排查与边界见[签名说明](../../../docs/specs/261027-desktop-macos-signing/design.md)。

桌面图标统一来自 PA 的 `public/avatars/idle.png`。更换头像后，在 `desktop/` 运行 `uv run --no-project --with pillow python scripts/generate-icon.py` 更新已提交的多尺寸 Windows ICO，再构建客户端。安装包、卸载程序、应用与托盘使用同一 PA 图标；保留 EXE 图标和产品信息写入，仅关闭代码签名。
