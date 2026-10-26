# 验证记录

## 已执行

2026-10-26，在 macOS ARM64 完成：

- Python `tests/test_sdk_authorization.py`：30 项通过，包含既有 Android、普通 SDK、新增桌面 PKCE、产品/state/callback 绑定、降级拒绝、过期与独立 cookie。
- agent-client：683 项通过、2 项已有跳过；公共 API 参考已生成，Socket 类型生成一致。
- PA 全套：199 项通过，包含 Android 与桌面的 cookie/state 及公开 SDK 序列化。
- BA 桌面和 PA 桌面单测通过；LoginPage 与 desktop-bridge 共 7 项通过，自动/手动入口、等待与取消均覆盖。
- workspace 类型检查通过；Python ruff 与 native 扩展编译通过；BA Web、PA Web/服务端与两套桌面构建通过。生产首屏依赖门禁通过。
- `pnpm --filter @agent/desktop test:window`：真实 Electron 验证外部 OAuth 页面交系统浏览器、原生窗口和登录页返回。
- 两套宿主分别执行 `electron scripts/check-browser-login.cjs [--pa]`：真实系统浏览器访问本机模拟授权服务，回调后主进程通过自身 session 请求完成入口，页面刷新后读到正确模拟身份；HttpOnly cookie 存在客户端，浏览器专用 cookie 不存在客户端。此项不是账号验收。
- Windows x64 两个 NSIS 安装包构建成功，尚未作为真实账号验收证据。
- 用户要求先验证 macOS，已额外构建 BA/PA ARM64 `.app`，包含原生 Darwin daemon；共享 daemon 路径按平台选择文件名。产物在 `~/large-artifacts/desktop-login-3940/macos/`。本地包使用 ad-hoc 临时签名并经 codesign 校验，未做 Developer ID 签名、公证或正式发布。

## 待验收

Windows 机器 `ly-tp`：Windows 11（10.0.26300.9711），默认浏览器 Edge（MSEdgeHTM），已确认 SSH 与桌面会话可用。

预览环境：`preview-app`。读取时 BA 为 `v2612.0.0-beta.47`，PA 为 `pa-v2610.0.0-beta.22`；这两个版本尚无本次桌面协议。目标 BA 地址由用户指定为 `https://agent.preview.bladeai.com.cn`，PA 既有地址为 `https://pa.preview.bladeai.com.cn`。

需先部署包含本次协议的匹配服务，再验证 macOS 真实账号和聊天。用户已明确授权合并、发版、部署、测试，将按两个产品的正式编号 beta 更新预览环境，不通过直接改容器源码绕过发布规则。

| Windows 硬准出 | 结果 |
| --- | --- |
| BA 密码（浏览器无登录态）→正确账号→消息回复 | 待验证 |
| BA 真实飞书→正确账号→消息回复 | 待验证 |
| PA 密码（浏览器无登录态）→正确账号→PA 发布回复 | 待验证 |
| PA 真实飞书→正确账号→PA 发布回复 | 待验证 |

刷新/重启/注销再登录、BA/PA 同时运行、真实网络失败/取消/切换服务亦需在匹配环境补证据。macOS 模拟服务 smoke 和构建不能替代这张表。用户要求先合并代码并部署测试；未满足四项前 issue 保持 OPEN。
