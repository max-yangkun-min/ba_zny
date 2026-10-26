# 真机返回链路修正

承接 #3937 / PR #3938；本次跟踪 #3943。上一版的模拟器原生回调 fixture 验证了 Intent 解析，但没有执行真实浏览器的包可见性判断。

Mi Note 10 / Android 16 的默认 Jelly 浏览器可正常完成 Preview 授权；点击指定 package 的 intent:// 返回链接后，却启动 market://search。Jelly 的 WebClient.startActivityForUrl 在 resolveActivity 返回 null 时判定 App 未安装并跳应用商店。系统实际能解析已安装 BA 的私有 scheme，故不能用该浏览器预检查作为返回依据。

完成页（BA/PA 共用）与中央 HTTPS 回调页统一使用已声明的产品私有 scheme；保留 HTTPS 应用链接，移除 package Intent。既有 App 无需重建或升级；state、产品、五分钟有效期及 PKCE 校验不变，回调不包含 PAT，不增加凭据暴露。即便另一 App 注册同一 scheme，也不能用截获的 code 兑换身份。

回归由现有 SDK 授权测试验证两个产品完成页的私有链接与 HTTPS 回调携带同一份授权参数；真机必须从 Jelly 网页按钮返回 App，并观察 App cookie 身份成功，不能用 adb am start 冒充浏览器返回。

当前证据：中央回调页修正后，BA 0.2.2 已通过真机 Jelly 点击返回，手机原生 android-session 200，随后 WebView /api/auth/me 使用 cookie 200。PA 及服务端主按钮验证在本 PR 交付评论登记。
