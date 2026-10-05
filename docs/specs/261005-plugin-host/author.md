# HTTP 插件的签名接入

标准 mcp.json 保留 loopback URL。manifest 的 Blade hosted_servers 提供启动命令。Host 为每个组织的每个 server 分配独立 loopback 端口；包声明的 URL 只保留协议和路径，启动程序监听 BLADE_PLUGIN_LISTEN 而不是固定端口。Host 提供 PLUGIN_ROOT、PLUGIN_DATA、HOME、TMPDIR、BLADE_PLUGIN_LISTEN；全局配置按 manifest 字段声明的 env 名注入。进程采用稳定的数字 uid，包只读，个人凭据从每次 tools/call 的 `_meta["cn.com.bladeai.agent/credentials"]` 读取。

Python ASGI 服务在启动前 `from blade_plugin_auth import PluginAuth`，用 `PluginAuth(mcp_app)` 包住 MCP 应用，再让 uvicorn 监听 BLADE_PLUGIN_LISTEN。此模块从 Host 支持目录通过 PYTHONPATH 提供，使用 sandbox 已有 cryptography。中间件公钥、plugin/server/generation 来自 Host 子进程变量，不用包自己持私钥。其它语言按 `ba/internal/host/sessionmcp/signature.go` 的 Verifier 语义验证 Ed25519；签名覆盖 HTTP 方法、原始 body SHA256、身份、目标、generation、30 秒有效期和一次性 nonce。

就绪探针带独立随机 `X-Blade-Plugin-Probe`，只可做 initialize、initialized、tools/list 和连接收尾，不能 tools/call。实际调用每个请求都有网关签名。Host 启动检查未经签名的 tools/list 必须拒绝，缺少签名中间件的包不会 ready，避免同容器其他插件直接绕过代理访问 loopback。

个人令牌缓存按 user + credential_revision 分开。登录失败返回 `isError:true`，并用 `_meta["cn.com.bladeai.agent/auth"]={"status":"login_required"}`，普通业务失败和超时不标过期。插件日志避免写密钥；Host 不收集原始 stdout/stderr，管理界面展示稳定业务原因。

一个插件的一组 server 共享同 uid/data。更新时全部旧进程退出才启动新进程，数据保留。插件自己保证 user 数据域隔离，不用会话 MCP session 当用户身份。
