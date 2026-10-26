# 实施与验收

- [x] SDK 一次性码增加独立 Android kind、S256 PKCE 与固定产品回调；BA cookie session 与 PA SDK 换码接通。
- [x] 两端共用原生交接；持久化五分钟请求，支持重建处理器后返回，校验 state/产品，导入独立 HttpOnly cookie。
- [x] 服务端原 SDK 与新增 PKCE/产品/降级绕过/重放回归通过；PA cookie/state 与 SDK 参数回归通过。
- [x] 两端共享原生 HTTPS/私有链接回传用例、cookie 导入、错 state/跨产品拒绝在 Android 15 模拟器通过。
- [x] 完成主机入口回归、CI 和审查；由 PR #3938 合并收尾。
- [x] 部署 Preview BA/PA 登录服务、中央 App Links 关联及回调页，验证公开链路。
- [x] 沿用原团队签名，分别发布 BA Android 0.2.2 / PA Android 0.2.1。

目标由用户明确为 Preview。Windows 不变；无真机，真实飞书账号授权缺口不以模拟器 fixture 冒充。

2026-10-26 交付证据：

- 代码与签名包来自 `b45768d`；BA Preview 镜像 `fix-android-browser-login-b45768d-amd64`，PA Preview 镜像 `dev-fix-android-browser-login-3a18dbe`（后续提交未改变 PA 服务代码）。镜像构建 run 40260697322 / 40259318483 均通过。
- Preview 两服务 healthy、重启数 0；公网 BA 同源请求抵达换码校验（无效码 400），第三方来源 403 且不设置 cookie；PA 登录发起绑定正确 origin 与 HttpOnly pa_auth。
- 最终 Android 15 模拟器 BA 4 / PA 6 项通过；正式签名 APK 均可覆盖安装，私有回调分别解析到对应 Activity；BA release lint 通过。
- 两个新版 APK 已发布中央下载服务；HTTPS App Links 文件已发布。模拟器 Google 域名自动验证未成功，主返回按钮因此使用固定包名 Intent，避免依赖域名验证服务；未把此项当成 App Links 成功证据。
- Preview 启动日志仍有既有历史记忆身份问题 #3812；相关代码相较原部署 revision 未变化，本次登录修复不关闭它。
