# 设计

## 归属与复用

独立桌面包位于 `apps/personal-agent/desktop`，在既有 pnpm workspace 内构建。Electron 加载用户配置的 PA 服务，使用系统窗口框架，避免为云端 UI 复制聊天实现。独立 appId、用户目录、登录 cookie、安装包与 Blade 客户端隔离。

复用 `web/apps/desktop` 的 DaemonManager 和 OAuthNavigation，通过包的显式子路径导出；用 esbuild 打包到桌面 main，Electron 不打进 JS。扩展 DaemonManager 的已连接反馈与隐藏 Windows 控制台，两个客户端共享测试覆盖。Windows NSIS 安装包携带从同一 checkout 构建的 blade.exe，不运行本地 PA Node 服务。

## 配对与权限

PA 新增 `/api/desktop/config` 返回公开 BA 地址，供主进程约束登录导航；`POST /api/desktop/pair` 通过现有 PA cookie 与 Origin 校验确认当前 owner，使用该 owner 的 BladeClient 调用 `/api/daemon/key/ensure`，返回 BA 地址、owner 与连接 key。renderer 无需接收 key：主进程使用独立持久 Electron session 的 fetch 访问该固定路径。

主进程只接受主窗口顶层 PA 页的身份刷新通知；本地设置页可配置服务地址、配对、暂停与启动选项。BA/OAuth 弹窗使用相同 cookie session，但不挂 preload。只允许配置的 PA、由 PA config 返回的 BA、既有 OAuthNavigation 校验的 OAuth 页面在应用内导航，其余 http(s) 外链交系统浏览器，其他协议拒绝。

客户端设置保存 serverUrl、pairedUserId 和 paused，不保存 key。配对是显式用户动作；重启时对比当前登录 owner 后恢复，owner 不同清除配对。退出登录在请求服务端注销前先停本机；主进程监听 PA session cookie 变化并定期确认身份，处理后台登录失效。暂停在托盘与设置共享同一状态，先落盘再停止进程。运行时凭据保留在 DaemonManager 内存；底层 daemon 仍遵循现有 CLI 凭据记录机制。

## 生命周期

启动默认显示窗口；Windows 登录项附带 `--background`，隐藏加载主窗口，保留托盘。重启保留暂停状态。单实例锁避免重复启动；退出等待 daemon 清理；卸载钩子调用 `--prepare-uninstall` 并移除登录项，不删除 PA 云端或用户本地文件。

共享 DaemonManager 的状态来自当前子进程的逐行 stderr：CLI 输出 `connected` 后才展示已连接，`connection error:` 后恢复连接中，进程退出显示失败。CLI 已负责退避重连，桌面不新增重复重连循环。

## 验证

- 配对接口：未登录、跨来源、owner 隔离、BA 失败、凭据响应禁止缓存。
- 桌面控制器：显式配对、暂停重启、退出/身份失效、不同账号与服务切换、迟到配对响应不恢复已暂停连接。
- 共享 daemon：分块状态反馈、断网重连、spawn 失败、独立实例冲突。
- 构建：PA typecheck/test/build，桌面 typecheck/test/build，Windows CI 构建 NSIS 并上传安装包。
- 当前为 Linux 开发环境：Windows 安装、开机启动、托盘与真实登录配对需 Windows 实机验收；没有相应证据前不宣称已验收。不包含签名、自动更新、线上部署或发版。

## 界面与首次使用

设置页以当前本机连接状态为主卡片，首次提供设置服务、登录账号、连接本机三步引导。登录进度来自主进程实际确认的 PA owner，不以曾配对作为仍登录的判断。未登录时主操作打开助手完成登录；已登录时一键配对。已连接时只呈现暂停主操作，暂停后呈现恢复；失败提供重试。服务配置成功后默认折叠，保留已配置地址与修改入口。

聊天页通过独立状态条展示本机访问状态，浏览器不显示桌面控件。配置界面使用本地 HTML/CSS/SVG、系统字体、可聚焦原生控件与 reduced-motion 支持，没有新增外部资源依赖。

## 2026-10-23 补充：配对身份检查与 PA 图标

配对按钮与后台刷新共用 `Connection.identify()`：身份请求失败时断开旧 daemon，保留配对记录以便重试；确认退出或切换账号时先清除旧配对。只有确认当前账号后才能请求配对凭据并启动连接，避免主动重试路径漏掉刷新已有的身份失效清理。覆盖已连接→网络失败→重试，以及已连接→登录过期→主动配对的回归场景。

PA 现有待机头像是唯一图标来源。运行时 PNG 由构建复制，Windows 多尺寸 ICO 由脚本生成并提交，供 EXE、NSIS 安装/卸载和托盘消费；安装向导侧栏使用同源头像生成的 RGB 位图。保留 `signExecutable: false`，开启资源编辑，避免关闭签名的同时跳过 EXE 图标写入。不改变共享 Blade 客户端图标或 daemon 协议。

## 2026-10-23 默认启动与更新的最终行为

后续实现取代首期“显式配对、无自动更新”的边界：新安装默认打开 PA 预览服务，确认当前登录身份后自动连接本机；默认 Windows 登录启动、默认检查和下载更新，设置仍可关闭并持久化。更新读取统一的 `https://dl.bladeai.com.cn/api/latest` JSON，而非 PA 同源 generic feed；先校验版本和 HTTPS 下载地址，拒绝下载重定向，下载完成后由用户确认启动独立 NSIS 安装进程。构建器仍生成 latest.yml/blockmap 供发布系统保存，不表示运行时消费该清单。

服务端已有更新文件读取路由只提供管理员发布的静态产物；它不代表中央下载服务已经上线。四端正式分发需分别标识 BA/PA 与平台，防止错误安装另一产品；正式签名、下载服务发布和 Windows 真机升级验收仍需独立证据。

本轮合并 main 保留 Android 下载/版本/提醒路由、部署卷和恢复逻辑，与桌面 config/pair 路由并存；不将移动端或浏览器当作桌面桥接的可信来源。

更新下载只使用 Updates 自己的 Promise/AbortController，不进入身份与本机访问的共享队列。手动检查立即启动后台检查并返回，状态由既有查询读取；普通退出先取消下载，再等待身份操作和停止 daemon，安装更新时保留已下载路径。真实 Electron 回归用 `pnpm --filter @agent/personal-agent-desktop test:controls` 注入挂起更新请求，验证暂停仍立即完成、退出触发取消，不需要真实账号或外网。
