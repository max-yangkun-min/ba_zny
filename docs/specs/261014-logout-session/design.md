# 退出登录后刷新恢复身份修复

关联 #3576。基线 ec34d7959。

前端以 8 秒竞速超时当作退出成功，服务端 SDK 在清 access/refresh Cookie 前等待令牌吊销，而 OAuth HTTP 超时为 60 秒。慢响应或失败时，登录页与浏览器凭据不一致。前端还向 SDK 已含 redirect 的 logout_url 追加同名参数；OAuth 服务取第一个 redirect，回到 /api/auth/login。单 provider 登录页自动跳转，缺少主动退出后等待用户操作的状态。在途 /api/auth/refresh 会写 Cookie，仅屏蔽迟到的 /me 状态更新不能防止退出后 Cookie 被写回。

## 方案与边界

- SDK 的 BladeClient.fetch 识别同后端 POST /api/auth/logout，在发送前等已有 refreshPromise 完成，并在退出请求期间拒绝启动新 Cookie 续期。计数支持同客户端多个在途退出请求，finally 回收。普通请求、Bearer/PAT 和公开接口形状不变。
- Web 保留已有 authEpoch 防迟到身份回写；退出时显示进度，等待真实服务端响应，取消 8 秒假成功。失败保留身份、重新连接 Socket 并提示重试，不能声称 Cookie 已删除。桌面 daemon 断开仍保留既有 5 秒兜底。
- 服务端成功后用 URL.searchParams.set 替换 redirect，落到 /login?logged_out=1。先更新当前地址，再清本地身份，避免 LoginPage 挂载即自动登录。无 OAuth 跳转地址时同样使用退出标记。
- LoginPage 在该地址等待点击统一登录；普通访问保持 SSO 自动跳转。启动恢复在明确退出页同样跳过 Cookie/token 身份恢复，避免其他标签页迟到写 Cookie 或统一认证撤销传播期间立即恢复身份。普通访问仍确认身份，无新增本地身份屏蔽缓存。跨标签页凭据失效沿用统一认证服务 RevokeUserTokens 的全用户 refresh 撤销及 access token 登出水位，SDK 客户端等待只保证本客户端的响应顺序，不声称删除所有标签页的 Cookie 响应。

覆盖内置 Web 的侧栏与头部两个退出入口，共享 MainApp 进度页；SDK 消费方通过原有 AuthResource.logout 使用请求协调。GET 退出（预览页切换账号）仍由 SDK 服务端路由处理，未改为主动退出页面；浏览器扩展的 logoutToken 是 PAT 本地清理，不属于 Cookie 退出。Python 与 Go 路由无变化，不增加 Python event loop 工作。

## 验证

回归测试覆盖超过 8 秒仍等待、请求失败可重试、唯一 redirect、主动退出页面刷新不读取迟到 Cookie 且等待点击、普通访问自动登录，以及在途续期先于退出完成、期间新 401 不续期。验证结果：SDK 全套 660 通过、2 跳过；相关 Web 测试 20 通过；SDK/Web 类型检查及 7 个代码文件 biome lint 通过。将 Web 实现临时恢复为基线后，相同回归测试出现 4 个预期失败（慢响应、失败保留身份、重复 redirect、退出后自动登录），再恢复修复代码复测通过。未使用真实部署的 OAuth/浏览器 Cookie jar 做端到端登录，不能把 mock 请求时序等同线上验收。

本 PR 不修改 OAuth 服务、Cookie 域、跨应用退出策略、PAT 撤销规则、SDK 版本握手或部署配置；不新增环境变量。
