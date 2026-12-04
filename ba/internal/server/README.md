# Go 入口路由所有权

`server.go` 的 `routes` 是 **Go 已接管路由** 的唯一声明。开发入口用它选择
本地 handler 或 Python fallback；`ba routes --nginx` / `--nginx-map` 从同一声明
生成 `docker/runtime/blade-agent-go-{routes,route-maps}.conf`。新增路由后运行
`make routes`，不要在 nginx include 中手写第二份声明。

## 入口

- 正式单容器：`docker/runtime/nginx.conf.template` 先匹配生成的 Go location；
  方法不匹配或未迁移 API 交给运行时选择的 Python worker pool。Socket.IO
  走 Go gateway；普通执行/队列由 Go 处理，保留产品事件交给 Python。
  浏览器插件的 WebSocket、命令和状态共用 Go gateway 的连接表，插件 ZIP 由 Python 打包。
  Daemon 设备连接和终端 WebSocket 由 Go 共用同一份连接表。Python 的管理、
  远程电脑和手机接口通过 Go 的回环服务查询在线状态与调用设备。Capture 事件由
  Go 经服务鉴权交给 Python 校验会话电脑权限并发布到会话房间。
  会话和 Daemon 的文件传输接口共用 Go 进程内记录与本地中转目录，设备指令走已有连接。
  网关重启后，在途传输需重新发起。回放固定使用 HTTP worker 0。多 worker 下，共享准备、全局维护和保留的进程内业务也由 HTTP worker 0 承担。
- 开发：`start_server.sh` 启动公网 Go 8020，通过 `--dev-fallback` 把未接管请求
  交给 Python 18020。Go 内部服务 18021 不等于公网入口。

## 保留边界

- 浏览器登录（`GET/POST /api/auth/login`）和 Casdoor 回调由 Go 处理。OAuth state 通过共享 Redis 保存 5 分钟，回调或登录表单提交时只能消费一次。登出、刷新、提供方列表和当前用户查询仍由 Python HTTP worker 处理。
- `GET /api/version` 仍由 Python 公开提供，不在 Go 已接管路由表，也不加鉴权。
- 会话列表（包括 `q` 搜索、URL 编码与重复参数）、详情、历史、`/turns`、
  `/turn-index`、`/turn-commands` 与全局搜索由 Go 接管。Go 独占公开 `POST /api/sessions`，
  创建会话目录、历史和索引，并广播列表事件。普通对话复用 Go 的模型目录缓存，目录首次加载或过期时由现有内部上游刷新。
  定制 Solution、技能与初始化、eager MCP、插件激活和匿名沙盒清理按需调用已鉴权的内部能力。
  原 Python 创建服务保留给进程内调用方。
- 两个入口都由 Go 解码查询参数，重复标量参数取最后一个值。示例路径开启时，
  Go 只在用户尚未导入时调用已鉴权的 Python 内部导入端点，完成后不再调用。
- `/api/internal` 和 `/internal` 的整段及子路径在公开 nginx 与开发 fallback
  入口均返回 404，不能交给 Python 或 SPA；相似名称如 `/api/internal-public`
  不受这个守卫影响。内部 callback 地址由部署定义负责，不通过开放公网路径修复。
- WebSocket upgrade 和 Socket.IO polling 保留其现有通道；这里的 ownership
  测试不代替认证与协议握手验证；普通会话不再读取 Python session owner。

共享样本 `testdata/route_ownership.json` 同时驱动 Go 的真实 dev router 测试与
`tests/test_cluster_nginx_config.py` 的真实模板/include 静态解析；生成产物还有
Go 字节级 parity 测试。此解析验证 location/map 选择，不冒充真实 nginx 进程 smoke。

插件入口 `POST /api/sessions/{session_id}/plugin-tools/{list|inspect|run}` 由 Go 直接完成认证、会话所有权和当前插件授权；参数只有来源 ID、工具名和业务参数。内部 runner 的固定工具通过受服务密钥保护的 `/api/internal/runner/plugins/` 调同一 dispatcher。安装包来自 Python 的 Hub 冷路径，内部发布只写当前安装的摘要与服务端缓存路径；每次调用不回调 Python。

文件打开方式入口 `POST /api/sessions/{session_id}/file-openers:open` 和 `file-openers:call` 由 Go 直接处理认证、插件准入、MCP App 资源与文件授权，不调用 Python、不写聊天归档。保存复用工作区的临时文件与原子替换；版本比对后立即写入，不加网关锁，因为沙盒文件写入不会遵守该锁，接受比对与替换之间的小窗口。

执行链短 Python 查询通过 Go 私有 `/internal/` 入口分配到现有 worker pool，仅 TCP 建连失败可切换；已发出的请求不重放。该入口要求服务鉴权，公开 internal 阻断保持。`session_service_routes` 存量行保留但不再用于业务寻址，详见 [收敛设计](../../../docs/specs/261014-go-session-runtime/design.md)。


无域名 Box 的预览端口由 BA 进程按既有租约监听，根路径 HTTP/WebSocket 转发至 BSS 固定入口，应用不需要适配平台路径前缀。`GET /api/sessions/{id}/ports`、`POST .../ports/acquire` 和 `DELETE .../ports/{port}` 的 Go 入口协调网络监听，租约业务和数据库写入仍由现有 Python 处理；两个调用入口（公开 API 和 runner 的平台工具）复用该处理器。保留 Python 权威是为避免两套租约实现，不给文件/Bash/MCP 热路径增加 Python 调用。

## 风格消息接入

`POST /api/hooks/packs/{name}/events` 是 Go 路由表显式登记的公开入口，
由 `packEventService.serveHook` 校验 `X-Blade-Key`，不使用登录态或请求体中的用户身份。
缺失、错误、轮换后的旧密钥和未启用的风格统一返回 401，且不写事件。
接入密钥按用户与风格生成，只存 SHA-256 哈希，生成响应只展示一次；
`GET/POST /api/packs/{name}/hook-key` 仍须登录，GET 不返回密钥。
单密钥每分钟最多接收 60 次，计数存数据库并使用现有账号风格事务锁，
多个网关共用额度；超限返回 429 与 Retry-After。正文上限与登录事件入口
一致（300 KiB，payload 最多 256 KiB），两者复用去重、落库与投递。
对外地址优先使用 `BLADE_PUBLIC_API_URL`，未配置时使用请求的公开地址；
回环地址不向用户展示。新增入口已运行 `make routes` 生成 nginx 配置，
`/api/internal` 与 `/internal` 的公开阻断保持。
