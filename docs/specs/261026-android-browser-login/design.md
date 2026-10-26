# Android 浏览器登录回到 App

基线 8decca267。用户要求同时修复 BA/PA 安卓：飞书授权切到浏览器后，登录结果必须回到发起请求的 App。

## 不变量与设计

1. 复用 SDK 一次性授权码，不传浏览器 cookie 或 PAT 到链接。原 SDK 弹窗及普通网页登录不改变。
2. Android 授权绑定产品、state 与 S256 PKCE challenge；校验 verifier 后才可消费 code。确认令牌与授权码均将这些字段组合绑定到既有 state_hash，并使用独立 Android kind；公开 state/challenge 不能拼成普通 SDK state 绕过 PKCE。不迁移表结构。错误 verifier、跨产品、过期及重放不得产生会话。
3. 回调地址由服务端固定为 dl.bladeai.com.cn/auth/{ba|pa}/android；授权完成页优先使用固定包名的 Android Intent 返回，避免依赖 Google 域名验证服务；HTTPS App Links 绑定现有团队证书与各自包名作为第二入口。未关联域名时页面仍提供指定包名的私有 scheme 返回按钮；私有 scheme 同样要求 PKCE，拦截链接不能兑换身份。不接受任意 redirect_uri。
4. 两端共用 Android 原生 BrowserLogin：App 私有偏好保存一个五分钟请求（state、verifier、原服务地址），支持进程重建；回调只发往保存的服务，不能由链接选择服务器。不同 state 的回调忽略，取消可重新发起。
5. BA 在自身 /api/auth/login 跳转处启动完整浏览器授权，成功后用新 android-session 端点消费 code，按既有 cookie policy 写入 App 自己的 HttpOnly 会话 cookie；该端点只接受请求自身 BA origin，拒绝第三方 SDK origin 安装会话，避免登录 CSRF。PA 拦截自己发起的 SDK 授权 popup，成功后向自己的 /api/auth/complete 递交 code/verifier，保留 pa_auth 绑定与现有服务端 SDK 换码。
6. Cookie 只由对应服务的成功响应提供并由原生导入对应 WebView；不写入网页 localStorage，不把 PAT 暴露给 JS 原生桥。登录完成重新加载原服务。
7. Python 仅登录冷路径新增同步 session 端点（线程池）；已有异步 authorize 的数据库操作仍用 to_thread，不增加 event loop 阻塞。PA 复用 SDK，不直连 BA 内部接口。

## 交付与验收

覆盖 BA SDK authorize/confirm/token/session、SDK 类型、PA auth complete、两个 Android manifests/入口/共享代码、Gradle/CI、中央域名关联与回调页。分别验证普通 SDK 不回归，PKCE/跨产品/重放拒绝，以及 Android 外部浏览器 -> HTTPS/私有链接 -> 正确 App -> 独立 cookie -> 页面已登录。模拟器用本地 fixture 完成闭环，不声称真实飞书账号验证。

两端 Android 分别递增版本，既有 APK 不覆盖。登录服务与 SDK 是前置，不能只发新 APK。无需新增环境变量；不修改 Windows、不引入版本握手、轮询登录状态或后端业务状态机。
