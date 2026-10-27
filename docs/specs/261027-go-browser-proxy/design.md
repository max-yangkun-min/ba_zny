# 浏览器数据通道迁移设计

基线与要求见 [requirements.md](requirements.md)。当前行为以 `server/routes/session_browser.py`、`host/sandbox/sandbox_service_provider.py` 和 `_grpc_browserd.py` 为准；#2685 的 Docker 前置和旧延迟归因不能直接作为本期实现或收益依据。

## 所有权

| 能力 | 本期归属 |
| --- | --- |
| 公开请求身份、会话归属、操作参数 | Go auth 与浏览器 handler |
| 普通 HTTP、WS 画面与控制消息传输 | Go 到 BSS panel/browserd |
| OAuth subject、BSS placement、只读容器查询 | 现有 Go resolver/连接池，浏览器 adapter 消费 |
| 当前公共 browser_home 配置 | 现有 Go PublicConfigHandler |
| 公开 wake、资源/CLI 发布、强制 warmup | Python 原实现 |
| 自愈的等待与后台执行 | Python 原 helper，Go 消费结果 |
| 浏览器标签的 session/controller 隔离 | browserd，Go 负责可信参数接线 |

正常调用为：客户端 → Go owned auth → 固定 BSS placement → 只读 Lookup/token → BSS panel → browserd。仅恢复调用为：Go → 服务鉴权内部 browser-heal → Python 原 warmup；恢复后 Go 在相应固定节点重新读取状态/token。

## 入口与注册

Go 路由表显式接管：

| 方法 | 路径尾部（共同前缀 `/api/sessions/{session_id}/browser`） |
| --- | --- |
| GET | `/health` |
| GET、POST | `/tabs` |
| DELETE | `/tabs/{tab_id}` |
| POST | `/tabs/{tab_id}/{op}` |
| POST | `/manual-control/{op}` |
| GET / WebSocket | `/stream` |

`POST /wake` 不加入 Go 所有权表。修改路由后由 `make -C ba routes` 生成两份 nginx include，不手写第二份路由声明。stream 已被 `admission.IsAgentTransport` 识别，不新增准入池或每用户连接限制。

建议 Go 文件以 `session_browser.go`（HTTP 与恢复）、`session_browser_bss.go`（身份/端点/token）、`session_browser_ws.go`（双向消息）分工；同一 handler 在 server.go 组装依赖。HTTP 使用 `auth.RequireOwnedSession`，stream 使用已有 `RequireOwnedSessionWithQueryToken`，权限逻辑不复制到各操作。

Python 在现有内部 runner router 增加 `browser-heal`，输入只有可信 session_id/user_id，先在 worker 校验归属，再调用 `_self_heal_browserd`，返回 `{healed, timed_out}`。沿用 service-key、内部 worker pool 和公开 internal 阻断。Go 不通过公开 wake 绕回产品鉴权，也不把这条内部能力暴露给 SDK。

## BSS 与已有 helper

- 复用 `resolveBSSSandboxUserID`，不要将 BA user id 当成 BSS subject。匿名/sessioncap 用户沿既有规则解析。
- 复用 `sandboxcluster.Resolve`、`Connection`、`NewHTTPTransport`。普通环境 panel/token 的回退按已有 `configureBSSPortProxy` 规则；可提取该规则供两个消费者共用，不能各维护一套不同的地址计算。所有节点字段按一次解析结果使用。
- 当前 Go 精简 proto 未声明 Lifecycle.Lookup，而 Python 已调用 `/blade.sandbox.v1.LifecycleService/Lookup`。实现时优先对现有请求/响应类型补齐这一只读调用；可补 proto 并生成，也可用固定 RPC 的 `ClientConnInterface.Invoke`，不引入另一套模型。禁止拿 EnsureCreated/EnsureRunning 冒充 Lookup。
- Lookup 请求使用现有 EnsureRunningRequest 的 user_id/default sandbox_type，响应沿用 EnsureRunningResponse。不存在或非 running 为 410；容器存在但 browserd 端口未发布为 503。
- browserd token 是固定服务端路径 `/tmp/blade-browserd.token`。Go 可以通过现有 FileService.ReadFile 读该路径，避免启动额外命令；读取失败与空值沿现有未就绪/token 拒绝路径处理。正常 token 获取不调用 Python。不为迁移添加新的长期状态机；若缓存，用容器和 placement 身份绑定，并在真实 token 拒绝/自愈后失效，不能永久记住旧 token。
- BSS panel `/api/mirror/browser/{subject}/{rest}` 只解析运行容器的端口并剥离 BSS Authorization/Cookie，**不会补 browserd token**。Go 必须提供 X-Browserd-Token，不能只改 URL 后直接反代。
- 已有 PublicConfigHandler.publicConfig 提供 browser_home。缺配置用 reset；配置失败采用来源既有可用快照/降级，不增加连接拒绝。JSON/base64 语义与现有 header 长度一致。明确采用公共配置已有的 24 小时 last-good 上限：Auth 来源中断超过 24 小时后，自定义首页回到 reset；旧 Python 无限期保留缓存。本期接受这一既有 Go 降级策略，不新增浏览器专属缓存。

## HTTP 转发契约

保留当前 HTTP 请求/响应较小 JSON 的完整读取方式，使用共享的内部直连 transport 和既有 10 秒预算，不增加重试或大小策略。构建全新上游 header，只带 BSS Authorization、X-Browserd-Token、X-Blade-Browser-Home，不能透传客户端认证头、Cookie 或任意 X-*。

响应仅保留原 status/body/content-type（默认 application/json），加 `Cache-Control: no-store`。不得因复用默认 ReverseProxy 而开始透传 Set-Cookie 等原来已被删除的头。

health 的上游固定 `/health`，用户 `ensure=1` 不转发。标签请求固定服务端 session。manual-control 的 controller 使用最后一个标量值并 URL 编码；操作 body 按原入口决定是否传递。

token 拒绝的判据仍是“401/403 且解析结果不是包含 error 的 JSON 对象”，不是匹配某句错误文字。重试次数维持一次，不把业务 JSON 403 转成自愈。

## 恢复矩阵

| 场景 | 行为 |
| --- | --- |
| health 发现未创建/停止 | 410，不 warmup |
| GET tabs 发现休眠 | 原 helper 自愈；成功重查并转发，超时 503，失败保留休眠结果 |
| 其他 HTTP 操作发现休眠 | 保留原结果，不自动唤醒 |
| HTTP 上游 token 401/403 | 自愈一次；成功重查 token/端点并重放本次请求，超时 503，失败返回原响应 |
| HTTP JSON error 403 | 原样返回，无 warmup |
| WS 起始端点 ProbeError | 原 helper 自愈；超时完成客户端握手后发 1013，真实失败保留拒绝语义 |
| WS 上游建连失败 | 同一客户端连接内自愈并重连一次；未完成 1013，最终失败 1011 |
| 任一 WS 正常关闭 | 停止另一方向，关闭上游并等待转发退出，不触发自愈 |
| 自愈等待超时或客户端离开 | Python shield 任务仍按原语义继续；最终异常由现有任务回收记录 |

WS query 删除所有 session/token，保留其余画质/设备参数，再追加唯一可信 session。使用内部直连 dialer，不能继承 HTTP_PROXY；上游 TLS 校验沿已有内部连接策略。text/binary 逐消息传递，保留长消息可用性，不以 gorilla 默认限制偷偷改变协议。1013 必须是浏览器能收到的实际 Close 帧，不能在 Upgrade 前返回一个被浏览器表现为1006的失败。

## 退出与消费链

删除 Python 对已接管公开传输路径的注册和专属转发逻辑。保留 wake、其状态/health辅助函数及 `_self_heal_browserd`。`_session_ws_proxy.pump_bidirectional` 如无其他调用可删除；`safe_close_websocket` 仍被手机路由消费，不可整包删除。删除会话时的标签关闭清理不是本期数据入口迁移范围，保持原功能。

消费方不改协议：Web BrowserMirror、agent-client connectors、agent-react loopback、扩展共享 SDK；PA `server/browser.ts` 自己还转发 browser API，必须核对 controller、token 和1013。UI 不需要知道后端语言。

## 验证与风险

复用 `tests/test_session_browser.py` 的业务场景迁移 Go HTTP/WS 测试；Python 保留仍归其所有的 wake/selfheal/shield 测试。测试不得仅断言函数被调用，需启动真实 HTTP、WS 和必要的 gRPC fixture 验证消息、状态与认证边界。route ownership样本与nginx模板解析同步更新。

真实 BSS smoke 需使用隔离环境：不启动现有业务会话，不停止已有容器，不替换服务、不发版。可沿现有 integration fixture 的 BSS_LIVE_TARGET 和已有 service token 连接独立环境，验证 health不唤醒、开tab、真实画面、controller共存及token轮换恢复。mock通过不能替代真实BSS/浏览器或容量证据。

主要风险是只读Lookup被替换为Ensure、节点/token错配、BA凭据泄漏、controller丢失、业务403误自愈，以及1013未实际送达。任务表逐项记录证据和未验证项。
