# 域名入口的端口提示设计

关联 #2969、#2970、#2972。开发端口的访问地址由平台产生，但现有端口清单和角色快照没有说明这个地址经过域名网关；已发布应用的部署回执也未说明浏览器入口与沙盒探活的差别。

## 领域判定与接口

`host.app_domain` 根据**实际返回的 URL** 判断是否为沙盒网关地址：解析 hostname 后交给已有的 `sandbox_port_from_host()`。`{HOST}:port` 和未配置域名时返回 `false`。服务端 `/ports/acquire`、`/ports` 与 `build_sandbox_port_mappings()` 复用此判定；后两者不自行猜测是否配置了域名。

`/ports/acquire` 新增 `via_gateway: bool`。`/ports` 的每个条目新增 `via_gateway: bool`；已分配端口补 `access_url`，即使未注册预览路径也能给出访问入口。保留现有 `preview_url` 字段。CLI 只在 `via_gateway` 为 true 时增加文本提示；`--json` 和 `--jq` 继续由 `format.Render` 直接处理结构化响应。

## 输出归属

- `blade port acquire/list`：说明网关实际发送目标 Host（默认 loopback），外部域名保留在 WebSocket Origin；框架若校验 Origin 则放行浏览器来源，HMR/WebSocket 连同源入口。Vite 的 `server.allowedHosts` 仅校验 Host。
- app-dev 角色提示词：完整保留端口使用规则，在网关端口行附加同一要求。`start-app` 与 `frontend-design` 只说明何时取端口并指回角色提示词。
- `blade app deploy up/status`：响应有 `external_url` 时，在原样 JSON 后说明发布代理的 HTTP 请求使用真实域名 Host，WebSocket 握手使用内部目标 Host、保留浏览器 Origin，且 `verify` 不经过浏览器域名入口。`deploy/SKILL.md` 也明确这点。

未配域名时，文本输出与原模板渲染维持原样。端口闲置回收由现有快照更新反映，不新增运行时状态或环境变量。

## 验证

覆盖域名 URL、`{HOST}:port` 与无域名三种判定；检查 CLI 文本/JSON 分支与旧输出；渲染 app-dev 角色模板对比非网关输出；运行相关 Python 与 Go 用例。服务端现有端口归属鉴权和反向代理请求路径不变。
