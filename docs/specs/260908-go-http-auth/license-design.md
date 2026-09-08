# A4：Go license 组件

对应 #2465，Related to #2461。行为依据为 [已批准契约](behavior-contract.md) 的 D4/D5、第 6 节。此项交付可独立测试的能力，不接入业务路由；A5 在可信用户容量登记后、ACL 前调用，用户事务必须已结束。

## 接口与错误

`license.New(baseURL, serviceToken)` 创建独立客户端；空参数读取已有 `BLADE_SERVICE_OAUTH_URL`、`BLADE_AGENT_LICENSE_SERVICE_TOKEN`。`Require(ctx, token)` 只校验证书，不验证用户凭证。`Close()` 取消并等待回源结束，关闭闲置连接，可重复调用。

A5 传入总鉴权剩余预算的 context。`ErrDenied` 包含明确 invalid、unknown、网络错误、配置缺失与错误报文，映射 403 且不清 Cookie；`ErrBusy` 为等待者容量拒绝，映射 503 与短 Retry-After；取消直接返回 context 错误，不继续业务；`ErrClosed` 仅用于关闭期间，不得当成凭证无效。网络或预算失败不提供新的证书宽限。SDK 的 JWT 撤销 fail-open 与本组件无关。

## 缓存、回源和生命周期

- 仅 `state="valid"` 且 `validate=true` 的成功检查可以放行并缓存。严格解析报文类型，不转发服务返回的任意消息或响应头。
- SHA-256(token) 为缓存键，不保存用户原始 token。有效期取检查完成时间加 300 秒与可解析 token exp 的较小值；exp 仅缩短缓存，不能认证身份。已过 exp 的凭证仍由身份验证器处理时钟容忍，fresh valid 可以通过 license，但不写成功缓存。
- 未过期命中直接放行，不回源；过期立即丢弃，unknown/invalid 不缓存。Go/Python 独立缓存；冷 Go 不能继承 Python 或另一 token 的宽限。
- 最多 4096 个缓存条目，满时淘汰最早到期条目。一次整机 live 请求可以同时服务不同 token，但不能复用另一 token 的历史缓存。合并只持续到本次回源完成。
- 最多 256 个等待者，最多一个当前回源（内部连接数限制为 1），不再建立等待队列。单个等待者取消不打断其他等待者；最后一个取消时取消回源。已取消旧请求不会向新 flight 交付结果。`Close` 禁止新请求并等待实际 goroutine 结束。
- 回源最长 5 秒；调用者自己的剩余预算可以更短。固定 GET 内网 `/api/v1/license/validate`，使用服务凭证，不带用户 token，不使用 shell 代理、不跟随重定向；响应体最多 64 KiB。复用连接。

容量数值是组件上限，不替代现有 HTTP ordinary/control/transport 配额。A6 仍需验证完整链路负载、取消与过载表现。

## 开发构建隔离

默认构建只编译 `dev_disabled.go`，无开发凭据验证代码、环境读取或公钥。源码 `start_server.sh` 使用 `-tags blade_dev`。两个正式 Docker 构建清空 GOFLAGS，断言选入 `dev_disabled.go`，再以同样构建设置编译。即使正式进程带开发环境值也无法开启旁路。

开发版仍要求 `BLADE_ENV` 非 production、现有 `BLADE_DEV_LICENSE_UNLOCK` 验签且未过期。使用 Python 的 secp256k1 公钥、SHA-1 与原始 64 字节 r||s；不替换曲线/摘要/签名格式。JSON 以排序、紧凑 UTF-8 编码，保留大整数，浮点规范化采用 Python repr 阈值，拒绝无效 Unicode、非有限数与超大输入。每次检查有效期；不缓存无限期放行。测试公钥只能通过包内验证函数传入，不暴露运行时替换公钥接口。

`testdata/generate_unlock.py` 使用 ecdsa 的公开固定测试私钥生成 golden，私钥标量 1 仅为测试数据，与真实公钥不匹配。Go 测试覆盖传输重新排版、Unicode、浮点/大整数、嵌套内容、过期及无效 exp；同时解析真实公钥。生产私钥和真实开发密串不入库。

## 验证与交接

- `GOWORK=off go -C ba test -race ./internal/license`
- `GOWORK=off go -C ba test -race -tags blade_dev ./internal/license`
- Go 1.22.12 同组测试；macOS 新版 dyld 需 `-ldflags=-linkmode=external`。
- 独立构建默认/开发版本，并用 `go list` 核对两种文件选择；检查启动脚本 shell 语法及既有信号转发用例。

本 PR 不做什么：不调用 Python、不接 A2 类型、不改鉴权路由/生产切流、不改现有 Python license、不改变证书策略、不增环境变量、不发版或部署。完整鉴权 2 秒预算、403/503/CORS/Cookie 映射、真实内网 license 和容量验收由 A5/A6 在组合版本验证；这些不是本组件单元测试已完成的结论。
