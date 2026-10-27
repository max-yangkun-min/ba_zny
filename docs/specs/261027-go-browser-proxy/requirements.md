# 浏览器数据通道迁移需求

基线 `05d686cc12f3c836ad22e647b4396bc5fe720d6b`。关联 #3998，Related to #2201、#2685。本项是用户授权的四个顺序 PR 中第三项。

## 目标与边界

用户打开浏览器面板、管理标签页或接管浏览器时，普通 HTTP 和画面 WebSocket 由 Go 直接连接 BSS；正常请求与每一帧不再经过 Python。保留现有公开 URL、方法、JSON、状态、权限和恢复行为，不新增 SDK 协议、数据库字段、部署环境变量。

公开唤醒 `/api/sessions/{session_id}/browser/wake`、资源发布、端口准备和强制 warmup 继续属于 Python。Go 仅在需要恢复时调用受服务鉴权保护的内部能力，不复制沙盒生命周期。

## 不变量与验收要求

- **R1 权限**：所有浏览器入口只允许会话所有者。会话不存在返回 404，已登录的其他用户返回 403；共享和项目成员身份不授予控制权。WebSocket 保留现有 query token 鉴权，普通 HTTP 不因此增加 query token 支持。
- **R2 数据通道**：health、tabs、标签页操作、manual-control、stream 的正常路径全部在 Go 完成。公开 wake 仍由 Python 提供，不能在两边同时注册相同迁移路由。
- **R3 只读探测**：health 与端点解析调用已有 BSS Lifecycle.Lookup，不用 EnsureCreated/EnsureRunning 代替。未创建或非 running 返回休眠结果；读取信息不创建或唤醒容器，不延长活跃时间。
- **R4 节点身份**：BA 用户身份先映射到经过验证的 OAuth subject；一次操作中的 subject、容器、gRPC endpoint、panel endpoint 和服务 token 必须来自同一 placement generation。不得在得到容器/token 后重新解析另一节点。
- **R5 凭据与会话隔离**：上游只能收到服务端提供的 BSS credential、browserd token、首页配置和业务请求体。用户 Cookie、BA Bearer 和 query token 不进入沙盒。每个标签页请求强制可信 session；WS 删除所有客户端 session/token 后只补一个服务端 session，保留画质等其余参数。
- **R6 操作语义**：标签页操作只支持 activate/reload/back/forward/navigate；manual-control 只支持 start/stop。controller 原样转义传递，重复标量取最后值。未知操作返回 404，不能请求上游或触发 warmup。
- **R7 HTTP 恢复**：GET tabs 遇休眠可自愈；health 和其他操作不因休眠自动唤醒。只有 401/403 且正文不是 browserd JSON error 信封时，才按 token 拒绝自愈并重试一次。业务级 403 不自愈。自愈超时返回可重试的 503，真实失败保留原结果；响应保持 no-store。
- **R8 WS 恢复**：支持 text/binary 双向转发，任一端关闭时释放另一端和转发 goroutine。上游建连失败自愈后在同一客户端连接重试一次；自愈尚未完成必须先完成握手，再发送 1013 Close 帧；最终不可恢复使用 1011。权限拒绝仍发生在正常数据传输之前。普通关闭不被误判为 token 故障。
- **R9 首页配置**：通过已有 Go 公共配置来源获取 browser_home；默认发送 reset，只接受对象且 base64 后不超过既有 16384 长度。配置不可用不能阻断核心浏览器连接。
- **R10 生命周期保留**：复用 Python 现有自愈的 15 秒等待、shield 后台 warmup 和最终异常回收。客户端取消或等待超时不等于 warmup 已失败，不引入新的任务调度或状态机。

## 非目标

不迁移整个沙盒生命周期，不重做 browserd/BSS 协议，不改变 Chrome 保活/休眠产品语义，不顺带迁移 app-proxy、手机隧道或浏览器标签关闭清理，不调整准入容量、保活间隔或前端重试预算。不发版、部署或操作既有业务容器；没有真实负载数据时不宣称容量收益。
