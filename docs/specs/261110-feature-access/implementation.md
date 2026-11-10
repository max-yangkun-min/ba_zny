# 用户能力接线

本次实现对应 #4388、#4389、#4390，上游事实源为 OAuth 能力快照，模型与媒体最终资格由 Gateway 决定，平台浏览器由 BSS 决定。BA 不复制分组/模型授权规则。

## 模型

`current_user` provider 的目录仅采用当前用户令牌返回的模型，不从管理员 custom 覆盖或启动默认补充资格。目录刷新绕过底层第二层缓存，失败后不继续展示旧资格；固定密钥和自有 provider 保留原有目录回退语义。新增选择、默认新会话和旧会话恢复使用同一用户归属。已保存的选择失效时要求重新选择，不删除首选并静默切换模型。

真实调用在 Gateway 再鉴权，不将目录当作授权保证。Go runner 的主调用、压缩及计划进度凭据由 `user_model_profile` 绑定，自动标题通过会话客户端绑定身份。错误公开文案不携带原始上游响应。

## 验证边界

局部授权回归测试覆盖两用户目录隔离、撤权、临时故障与管理员覆盖不能恢复资格。它们不等同真实 Gateway、跨机浏览器或 PA 持久时间线验收。实际生产型号、费率和部署不在本 PR 范围。

## 浏览器

能力查询复用现有 OAuth `internal_endpoint` / `service_key`（scope `capabilities:read`）。本地 BA 用户必须通过 `oauth_accounts` 的 Casdoor subject 映射，未绑定为 unknown，不能拿任意本地 ID 查询。匿名沙盒没有 OAuth subject，浏览器不继承创建者资格。成功缓存只到 OAuth 绝对过期时间与请求开始后 30 秒的较早值；失败短缓存 3 秒，绝不续期 allow。服务未配置时只影响受限能力展示，不影响普通 shell/文件。

SDK `client.capabilities.get()` 与 React `useCapabilities(client)` 提供 known/unknown 快照，Web 的浏览器入口消费它。扩展/嵌入宿主可消费同一公开能力；既有外部浏览器/Daemon 不改为平台浏览器。运行时标准 `platform_capabilities` diff Context 描述资格，内置 `sandbox-browser` Skill 仅对已开通用户展示。Context 只在逻辑执行准备与工具发现阶段查询，不在 token 路径查询。Python 复用现有身份/配置权威，网络在工作线程中执行；Go runner 的冷路径读取该快照，普通工具执行不依赖 OAuth 网络成功。

BSS 同目录 broker 的权威接口为 Unix HTTP：browserd 用 `GET /authorize`，CLI 用 `GET /prepare` 在授权后按需准备浏览器（避免普通 EnsureRunning 等待 OAuth，也避免 browserd 健康检查递归准备），凭据 `X-Browserd-Token` 使用现有 browser.token；没有 caller 可填 subject。200 为 `{expires_at: RFC3339Nano}`，401 凭据错误，403 `browser_use_denied`，503 为资格或 runtime 绑定暂不可用。CLI 在 `Session.browser_for` 返回任何已有默认 CDP 连接之前查询，browserd 在每个受保护 HTTP 请求前查询，不跨请求缓存 allow。自备 CDP 不受影响。平台 socket 沿现有 `BLADE_BROWSERD_SOCKET` / `BROWSERD_SOCKET_PATH` 推导 broker，不增加配置项。BSS 保留 runtime/owner/node/generation 校验。

明确资格拒绝不走 token 自愈；HTTP/WS 区分未开通与暂不可用。BSS 的镜像连接租期最长 30 秒，到期重连；在途动作结果可能未知，不自动重放，不杀 Chrome/沙盒、不删除数据。用户 root 主动改写程序不属于本期恶意隔离目标。

## 媒体

按 Gateway 共享契约接入 `/images/generations`、`/videos/generations` 与各自 owner 查询端点。使用平台当前 `current_user` provider 地址和当前用户 PAT；固定密钥/自有 provider 不被当作平台媒体凭据。没有默认模型 ID，先用 `platform:media/models` 查询 `kind=image/video`，聊天目录剔除这些非聊天模型。不提供供应商密钥/直接火山调用，不新增环境变量。可选尺寸、时长、比例、分辨率和水印不传时由运营已配置的 provider 决定，BA 不猜参数。

lazy 工具包括 `image_generate`、`image_query`、`video_submit`、`video_query`；新生成按快照展示，已存在任务由 owner 在撤权后继续查询。最终资格/额度/任务归属由 Gateway 校验，工具参数不接受身份。提交失败或结果未知不自动重试；查询只是一次查询，不启动后台轮询。引用进入原工具结果/历史，恢复后按原 ID 查询。

成功成果立即通过不带任何用户/服务/供应商凭据的新 HTTP client 下载（仅 HTTPS，最多 5 次 HTTPS 跳转，单文件 100 MB），通过现有 Go sandbox execution 文件接口保存，生成现有 artifact 元数据，流式与历史沿既有同一事件投影。供应商链接不代替附件。宿主需要显式消息发布时（例如 PA）由智能体使用宿主现有发布工具把路径交付给用户，不能把调试工具结果当作已发布。媒体 POST 没有幂等保证，超时提示结果未知；图片成功恢复使用原 request_id，视频使用原 id。

## 本 PR 不做什么

不实现 OAuth 授权组、Gateway provider/收费、另一份资格规则、自动媒体工作流、后台轮询、新版本握手、模型 ID/费率猜测、发版、部署或 runtime-source digest 更新。BSS 的发布物料仍需从正式主分支来源生成真实 digest，再按发布流程更新。

## 验收范围与 #4132

- I1/I2：不修改输入可靠队列、消费幂等或原生提问；已有后续输入语义保持，真实 PA 继续输入仍需联验。
- I3：触达模型身份、浏览器工具与媒体保存/发布；本地证明 HTTP/Unix 认证、拒绝、恢复及文件 artifact 接线。真实存储→runner→上游→PA 持久发布尚未运行，不能声称通过。
- I4：Context 使用标准 diff 投影；附件沿现有 artifact 通道，未另建实时/历史格式；真实浏览器/媒体的刷新与历史恢复尚需联验。
- I5：媒体身份来自当前会话与用户令牌，恢复引用留在原工具记录；最终 owner 由 Gateway 再校验。真实跨用户、重启及 PA 活动归属需要部署联验。

内置 Web、扩展、嵌入宿主和 PA 均共享 SDK 模型选择逻辑。仅内置 Web 有平台浏览器镜像入口；外部宿主能力 API 可复用但不自动新增浏览器面板。没有修改 PA 的活动/发布协议，不能以两侧 mock 声称端到端完成。
