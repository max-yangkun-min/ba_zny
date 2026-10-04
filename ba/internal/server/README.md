# Go 入口路由所有权

`server.go` 的 `routes` 是 **Go 已接管路由** 的唯一声明。开发入口用它选择
本地 handler 或 Python fallback；`ba routes --nginx` / `--nginx-map` 从同一声明
生成 `docker/runtime/blade-agent-go-{routes,route-maps}.conf`。新增路由后运行
`make routes`，不要在 nginx include 中手写第二份声明。

## 三种仍有消费者的入口

- 正式单容器：`docker/runtime/nginx.conf.template` 先匹配生成的 Go location；
  方法不匹配或未迁移 API 交给运行时选择的 Python worker pool。Socket.IO
  走 Python socket upstream，browser/daemon 连接走专用 daemon worker。
- 开发：`start_server.sh` 启动公网 Go 8020，通过 `--dev-fallback` 把未接管请求
  交给 Python 18020。Go 内部服务 18021 不等于公网入口。
- legacy cluster/mess：各自 nginx `/api/` 的 `^~` 仍交给 gateway/Python worker，
  不包含 Go 生成路由。这些 compose 直接启动 uvicorn，因此 Python 中的历史等
  兼容 handler 仍有消费者，不能仅因正式入口已接管就删掉。是否下线这些拓扑需
  独立使用证据，本项不下线。

## 保留边界

- `GET /api/version` 仍由 Python 公开提供，不在 Go 已接管路由表，也不加鉴权。
- 普通 session GET 与 `/turns`（包括 `from_entry_id` 定位）由 Go 接管；session
  写入、非空 `q` 搜索、`/turn-index` 仍交给 Python。
- Go 按 Starlette 的“最后一个 q、去空白”语义判定搜索；nginx 对重复或百分号编码
  参数保守回落 Python。因此 `q=budget&q=`、`q=%20` 等请求在两个入口的
  **实现 owner 可以不同**，不能把这些已知差异误当迁移完成或搜索丢失。
- `/api/internal` 和 `/internal` 的整段及子路径在公开 nginx 与开发 fallback
  入口均返回 404，不能交给 Python 或 SPA；相似名称如 `/api/internal-public`
  不受这个守卫影响。内部 callback 地址由部署定义负责，不通过开放公网路径修复。
- WebSocket upgrade 和 Socket.IO polling 保留其现有通道；这里的 ownership
  测试不代替认证、协议握手或 session owner 验证。

共享样本 `testdata/route_ownership.json` 同时驱动 Go 的真实 dev router 测试与
`tests/test_cluster_nginx_config.py` 的真实模板/include 静态解析；生成产物还有
Go 字节级 parity 测试。此解析验证 location/map 选择，不冒充真实 nginx 进程 smoke。
