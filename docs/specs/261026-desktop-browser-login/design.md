# 桌面系统浏览器登录设计

基线：c5e55b48c，已含 #3938。对应 #3940；在桌面登录范围内取代 #3421 的 Electron 内 OAuth 选择。普通网页仍使用 SDK 弹窗，Android 保留其已发布的协议。

## 授权契约与所有权

Python `sdk_auth.py` 继续拥有公开 `/api/auth/sdk/*`，由既有 Go 公共代理转发；不增加 Go→Python 调用，不改变 `/api/version` 或 internal 阻断。现有授权表增加 desktop_confirmation / desktop_authorization_code 两个 kind，无新表或迁移；数据库操作继续在线程池执行。

GET/POST authorize 和 POST token 增加 `desktop_app: ba|pa`、`callback_uri`；桌面同时需要既有 `code_challenge` / `code_verifier`。只允许规范形式 `http://127.0.0.1:<非零端口>/auth/callback`，无凭据、查询或 fragment。Android 和 desktop 字段互斥，callback 不可单独使用。桌面 state binding 包含 state、product、challenge、callback，origin 继续由 store 独立绑定。不同 kind 防止将 native proof 移除后走普通 SDK 换码。

授权完成页向固定 loopback URL 回传短期 code/state/status，URL 不含 PAT。BA 新增 POST `/api/auth/sdk/desktop-session`，只接受 desktop_app=ba 且 client_origin、Origin 与服务自身同源；与 android-session 共用安装 cookie 的实现，不复制 cookie policy。PA 仍用 POST `/api/auth/start`、`/complete`，start 保存并绑定桌面 callback/challenge，complete 校验 pending cookie/state 后通过 BladeClient.exchangeCode 发送 desktopApp=pa、callbackUri、codeVerifier；Android 现有 verifier→androidApp=pa 路径仅在非桌面事务中适用。

SDK ExchangeCodeParams 增加 desktopApp/callbackUri，仍只有 codeVerifier 一种 proof 字段。生成公开 API 参考并补说明。Python SDK 没有此浏览器授权入口，无需增加重复实现。

## 桌面生命周期

共享 `web/apps/desktop/src/main/browser-login.ts`，PA 经 @agent/desktop 导出使用。主进程保存服务快照，先 listen(0, 127.0.0.1)，再发起 PA start 或构造 BA authorize，最后 shell.openExternal。HTTP listener 只处理固定路径的 GET、正确 Host/state 和明确结果。监听与网络请求最多五分钟，取消通过 AbortController 结束；没有后台轮询。

两套 IPC 只允许所属服务顶层主页面发起/取消，不接收 URL 或 proof。BA 使用主窗口 session，PA 使用 persist:personal-agent session 完成请求，均 credentials=include，使客户端自己接收 Set-Cookie。系统浏览器 cookie 不进入 Electron。成功后主窗口回到保存的服务地址；PA 同步 Connection.refresh，沿用 cookie changed 的身份更新。切换服务、退出、重新加载登录页及页面离开时取消事务，关闭窗口也取消。登录按钮等待期间禁用并提供取消。

BA LoginPage 的唯一 provider 自动登录和手动按钮都先判断桌面桥，进入统一 startLogin；浏览器仍用原授权 URL。PA api.login 在创建 popup 之前判断桌面桥。桌面导航守卫只接纳产品同源页面与本地设置，移除旧 OAuth 允许名单及 about:blank 登录子窗。

## 验证与风险

服务端回归覆盖桌面完整换码、客户端独立 cookie、错误 state/verifier/callback/产品、过期、重放和降级，重跑 Android 全部已有测试。共享 listener 用真实 localhost HTTP 覆盖成功、错误回调、取消/超时及打开失败。PA 验证 state/cookie 与平台绑定，SDK 验证序列化；两个宿主完成 typecheck/build。真实 Electron 和 Windows 安装包测试另记录，不能用 mock 代替密码/飞书验收。

用户随后要求先构建本地 macOS 包验证，额外提供 ARM64 `.app` 和原生 daemon，未扩展 macOS 自动更新、签名或公证体系。

范围不含发版部署、Android 回调重做、账号体系替换、签名体系、额外版本握手。用户随后明确要求按合并、发版、部署、测试的顺序执行；代码检查通过后可先合并，但没有四项 Windows 证据不关闭 issue。
