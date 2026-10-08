# 桌面登录与插件连接状态修复

2026-10-08 只读核验线上 `/api/auth/login`：返回 302 到
`https://oauth.bladeai.com.cn/oauth/authorize`，client_id 为 blade-os，回调为
`https://agent.bladeai.com.cn/api/auth/oauth/casdoor/callback`。
SDK 的回调路由名仍是 casdoor，不表示实际 provider 是 Casdoor。
授权页当前有账号密码表单与飞书入口。未使用用户凭证完成真实登录。

桌面导航判断独立为可测试的 OAuthNavigation。按 SDK 当前支持的 provider 放行
`/oauth/authorize` 和 `/login/oauth/authorize`，首次放行须带 client_id 和指向
当前 Blade 服务鉴权回调的 redirect_uri，仅接受 HTTP/HTTPS。随后允许同源登录页，
带完整授权参数的请求仍须校验回调。更换服务 origin 清空 OAuth origin 记录。
通过 web-contents-created 为主窗口和子窗口统一挂 will-navigate、will-redirect
与 window.open 守卫；远程 OAuth 页面继续不能使用 Blade 本地 IPC。

`/api/browser/clients` 读取进程内 BrowserChannelManager，必须与插件 WebSocket、
command、status 落在同一 worker。新增 nginx 精确 location，复用
BLADE_AGENT_DAEMON_UPSTREAM 与现有代理头；单 worker 部署仍指向原业务进程。
无新增 Python IO、转发请求或事件循环开销，插件包下载继续走普通 API。

验证覆盖两种授权路径、错误回调、外部链接、服务器切换、桌面类型检查与构建，
以及四个插件入口和 daemon WebSocket 的 upstream 一致性。
## 2026-10-09 登录与评审收尾

飞书入口只接受 open.feishu.cn 和 accounts.feishu.cn 的 HTTPS `/open-apis/authen/v1/authorize`，
redirect_uri 必须返回已登记 OAuth origin 的 `/api/v1/auth/feishu/callback`。
实测授权入口会跳到 passport.feishu.cn 和 accounts.feishu.cn 的 HTTPS `/accounts/page/login`，以及 login.feishu.cn 的 `/accounts/trap`；
仅在它的 redirect_uri 是上面合法的飞书授权 URL 时放行，校验完整嵌套回调。
同一判断继续覆盖导航、302 和窗口打开；不将飞书 origin 加入一般同源许可，
也不扩大 assertBladePage 的 IPC 权限。普通外链继续交给系统浏览器。

设置/离线页只按随包文件的完整 URL 匹配，并检查顶层 frame。
本机进程启动失败清除子进程引用，向用户返回可重试的失败状态。
账号的在线电脑列表不能识别当前桌面本机，因此删除自动授权，复用已有电脑选择器。
SDK 默认运行时保持服务端选择，普通 Web 会话仍明确使用沙盒。

升级保留桌面设置和 cookie；在外部浏览器中进行了一半的登录需回桌面重新发起。
桌面退出按已有所有权逻辑回收受管 daemon，独立 daemon 不变。
服务端同时交付 Web 身份桥接及 ensure 接口；ensure 复用既有 key。
服务端重启会丢失进程内 OAuth state，在途授权需重新发起。
本次没有数据库、Plugin Host 或插件进程生命周期变化。
Windows 真机、真实飞书账号授权、生产 Secure cookie、多 worker OAuth 回调未验证。

## 新一轮 review 收尾

用户主动断开后在当前客户端进程内保持断开，刷新、重复身份确认和账号切换仅更新
供用户主动重连使用的凭据，不自动重启。明确重连或新客户端进程取消该选择。
默认电脑卡片只显示其自己的在线状态；客户端本机连接单列，进程启动仅显示“连接已启动”，
不等同在线。插件引导复用已有 Chrome/Edge 启动桥，保留手动目录入口。

## 身份与电脑选择统一收尾

daemon key 请求前和返回后，都检查身份是否仍是当前用户/代次且没有退出。
身份校验由 auth-store 提供闭包，桥接层只在校验通过后发送 IPC，避免引入循环依赖。
电脑目录只展示与供用户选择，首页创建与电脑选择器两处自动猜本机均删除；
首页、会话和普通浏览器使用同一明确勾选方式。打开插件目录复用已有 openFolder 的错误处理。

## 交付边界与标题栏

需求 I1 为 Electron + Go daemon 连接已有服务，不包含 Windows Python 后端。
删除本 PR 为 Windows Python 增加的资源发布/读取 fallback，保留 main 的 POSIX
目录句柄与 no-follow 安全边界；Windows 安装包和 Go daemon 不调用这些 Python 分支。
Blade 顶层页可读取当前服务器，OAuth/飞书与任意 file 页仍无权限；服务器设置写权限不变。
外部 OAuth 页面卸载 Web 自绘标题栏的 P2 另行跟踪；本 PR 不重构 OAuth 子窗口/回调所有权。

所有导航兜底仅把 HTTP/HTTPS 网页交给系统浏览器，file、UNC 和自定义协议不调用本机 handler。
独立 daemon 的死亡记录处理 P2 单独跟踪，本轮不改变接管或杀进程逻辑。

## #3423：固定插件目录的准备所有权

ExtensionManager 是固定目录的唯一写入者。自动和手动入口共享一个在途 Promise，
状态由主进程提供，设置页轮询同一 updating 状态并禁用准备按钮。

| 操作 | 行为 |
| --- | --- |
| 同时自动、手动准备 | 复用先进入的任务；不同时提交或回滚 |
| 解压失败 | 保留正式目录，释放在途任务，下次可重试 |
| 切换服务器 | applyServer 先使当前准备代次失效，等其清理后再装载新服务器；提交前检查代次 |
| 切换时已进入目录提交 | 等提交收尾，再切换；新页面不与旧目录写入重叠 |
| 客户端重启 | 从正式目录读取真实 buildId；启动恢复不能覆盖在途更新状态 |

选择等待已有准备收尾，是为了让目录交换与服务器切换仍只有一个所有者；
不增加取消进程、排队状态机或后端工作流。等待仅发生在主动切换服务器时，
不影响普通聊天和首屏。未提交的过期 staging 清理，正式目录保留。
客户端升级沿用持久目录；失败可回到原客户端镜像，未增加数据库或配置格式。
本项与 Plugin Host 的插件进程升级无关，不修改其恢复或在途调用策略。
Windows 真 PowerShell 和浏览器重载仍需真机验收；macOS 用受控解压 fixture
结合真实文件校验、目录交换和重启恢复覆盖目录生命周期。
