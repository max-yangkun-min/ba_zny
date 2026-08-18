# 技术设计

## 架构概览

BA 内新增一个统一端点模块，负责两类互不混用的数据：

- `internal services`：BA 后端到 Hub、OS、OAuth 的地址，来自
  `BLADE_SERVICE_*_URL`；不读取旧地址变量。
- `public endpoints`：浏览器可访问地址，生产默认来自固定挂载点
  `/etc/blade/endpoints.json`，通过同源 `/config.json` 暴露。

```mermaid
flowchart LR
    ENV[BLADE_SERVICE_*_URL] --> INTERNAL[后端服务地址表]
    FILE[endpoints.json] --> PUBLIC[公开端点校验器]
    PUBLIC --> ROUTE[GET /config.json]
    PUBLIC --> ANALYTICS[应用分析回调地址]
    INTERNAL --> PROMPT[platform-services 上下文]
    PUBLIC --> PROMPT
    ORIGIN[当前会话请求 origin] --> PROMPT
    ROUTE --> SDK[agent-client 端点加载器]
    SDK --> WEB[BA Web 跨服务入口]
```

BA 自身 API、Socket.IO、沙箱 CLI 和 daemon 不经过公开端点表：它们已有独立且不同的
网络契约。多实例部署的 `BLADE_AGENT_SERVICE_URL` 仍表示某个 BA 实例的路由身份，
也不替换成平台表里的 `BLADE_SERVICE_AGENT_URL`。

## 后端设计

### 统一模块

在 `host/src/blade_agent/host/service_endpoints.py` 中提供：

- `optional_service_url(name)`：返回内部地址或 `None`。
- `service_url(name)`：缺失时抛 `ServiceNotConfigured`。
- `load_public_endpoints()`：读取并校验公开端点文件，或生成受限开发投影。
- `public_service_url(name)`：给 BA 服务端需要生成浏览器地址的调用方使用。

服务名和环境变量使用显式表，不通过大小写转换推导：

| 服务名 | 环境变量 |
| --- | --- |
| `os` | `BLADE_SERVICE_OS_URL` |
| `hub` | `BLADE_SERVICE_HUB_URL` |
| `oauth` | `BLADE_SERVICE_OAUTH_URL` |
| `agent` | `BLADE_SERVICE_AGENT_URL` |
| `llmGateway` | `BLADE_SERVICE_LLM_GATEWAY_URL` |
| `gitea` | `BLADE_SERVICE_GITEA_URL` |
| `tile` | `BLADE_SERVICE_TILE_URL` |

显式传给客户端构造函数的地址仍可用于测试依赖注入；环境发现只认上表的新变量。

### 公开配置格式

```json
{
  "services": {
    "os": "http://192.168.130.22",
    "hub": "http://192.168.130.22:8010",
    "agent": "http://192.168.130.22:8020",
    "tile": "http://192.168.130.22:30022"
  }
}
```

本阶段 BA 只理解 `services` 中已定义的服务名，不预埋尚未消费的
`appBaseDomain`。`endpoints.json` 是平台共享文件，因此校验器保留它不认识的服务和
顶层字段；这只是保证同一文件可被多个服务共同挂载，不代表 BA 已支持这些字段。
`services.agent` 是唯一额外收紧为纯 origin 的服务：SDK 授权路由和沙箱浏览器认证 cookie
都固定在 Server 根路径下，带 base path 的 Agent 地址在完整链路支持前应于启动期拒绝，
不能让配置通过后再在登录时失败。Hub、OS、Tile 等服务仍允许自身 base path。

生产环境固定读取 `/etc/blade/endpoints.json`，不增加路径覆盖环境变量。每次请求重新读取
文件，使部署器原子替换文件后无需重启 BA；BA 启动时会先校验内部、公开两张表，已配置的
内部地址无效、公开文件缺失或内容无效都阻止启动。若运行中配置变坏，接口明确返回 500，
不回退陈旧数据。
部署器在宿主机维护 `/opt/blade/endpoints.json`，并把它只读挂载到每个需要读取或暴露
公开地址的 BA/Nginx 容器的上述固定路径。

非生产环境在固定文件不存在时可投影 `BLADE_SERVICE_*_URL`，方便 Vite 与本地后端只维护
一份 `.env`。生产环境禁止投影；`BLADE_PUBLIC_API_URL` 只保留其既有沙箱回连语义。

### HTTP 与缓存

新增公开、无需鉴权的 `GET /config.json`。响应固定：

```http
Content-Type: application/json
Cache-Control: no-store
```

SPA 入口 HTML 从 `no-cache` 收紧为 `no-store`；hash 静态资源策略不变。`config.json`
由显式路由处理，不放进 `web/apps/web/public/`，避免镜像内出现陈旧兜底文件。

BA 支持三条部署入口，配置契约必须同时贯通：FastAPI 直出直接命中路由；
`cluster_mode` 和 `mess_mode` 的 Nginx 都从 `/etc/blade/endpoints.json` 直接 alias，
不把公开配置交给 gateway 或随机 BA 实例。两份 Nginx 配置都在精确 `/index.html`
location 增加 `no-store`，SPA fallback 的内部重定向会复用同一策略。

## 前端设计

`@blade-hq/agent-client` 新增无状态能力：

- `loadPlatformEndpoints({ baseUrl?, fetchImpl? })`
- `resolveServiceUrl(config, name, path?)`
- `EMPTY_PLATFORM_ENDPOINTS` 和对应类型

加载器使用调用方提供的部署 base URL；未提供时从 `<base>` 或当前 origin 自定位。
BA Web 显式传入 Vite `BASE_URL`，保证直接打开 SPA 深层路由时仍读取正确地址。请求超过
3 秒、网络失败或格式错误都返回空配置，避免阻断 BA 自身功能或让业务组件消费半份拓扑。

BA Web 增加一个很薄的装配模块持有本次页面加载的配置快照。`main.tsx` 在 React 挂载前
等待该请求完成；失败只得到空配置，不阻断聊天。跨服务入口读取此快照。

### 缺失语义

非 mock OAuth 缺少 `BLADE_SERVICE_OAUTH_URL` 时阻止启动。Hub、OS 等可选集成缺少地址时
在对应后端入口明确报未配置；前端缺少 `services.os` 或 `services.hub` 时隐藏跳转或显示
未配置，不推导主机和端口。

## 智能体平台服务上下文

Prompt 在每次构造时读取内部服务环境变量和当前公开端点文件，并结合会话在 Socket.IO 握手时
记录的请求 origin，生成独立的 `<platform-services>` 块：

```xml
<platform-services>
当前请求 origin：https://agent.example.com
后端内部地址：
- hub: http://bh:8010
- tile: http://tile-server:8030
浏览器公开地址：
- agent: https://agent.example.com
- hub: https://hub.example.com
- tile: https://maps.example.com
</platform-services>
```

该块是运行环境事实，不是健康探测结果。内部表只用于理解后端拓扑，禁止复制到浏览器代码；
公开表用于用户链接和页面资源。Hub Skill 的搜索、安装和使用仍走 `blade hub` CLI，经 BA 后端
代理到内部 Hub。

地址选择顺序如下：

1. BA 浏览器地址优先使用 `services.agent`，缺失时使用当前请求的完整 origin。
2. Hub 和地图图床优先使用 `services.hub`、`services.tile`。
3. 为保持尚未生成完整公开表的 HTTP 盒子部署可用，Skill 可以把当前请求 hostname 与旧拓扑
   端口 `8010`、`30022` 组合成候选，但必须请求真实资源验证；HTTPS 下禁止该回退。
4. 没有公开配置、请求来源或验证证据时明确报告未配置。

请求来源是会话数据，不放进进程级 `PromptBuilder` getter。根智能体、fork 子智能体和 token
估算路径都从同一个会话 resolver 读取并传给 Prompt。请求 authority 保留显式端口；不存在当前
会话记录时不再使用进程级“最近一次访问”推导平台服务，避免多入口部署串用其他会话的地址。

沙箱内置浏览器的认证配置同时保留沙箱内部 `BLADE_API_URL`、公开 `services.agent` 和当前请求
origin，去重后写入；不再构造 `scheme://hostname:8020`。

## 覆盖面

### 调用方

- Hub：技能搜索、下载、资源、Solution 同步、模板中心、网络诊断。
- OS：用户目录解析、软件工厂部署、在线状态、市场和图标管理。
- OAuth：license 校验与生产启动守卫。
- 应用发布：分析脚本需要浏览器可访问的 BA 地址。
- 启动：公开配置需要启动期校验；不能只在路由请求时发现错误。
- 部署入口：FastAPI、cluster Nginx、mess Nginx 必须产生相同的公开配置与
  HTML 缓存结果。

### 消费方

- BA 内置 Web 的 Blade OS 跳转和 BladeHub 引导。
- `@blade-hq/agent-client` 公共导出。
- 根智能体、fork 子智能体和 token 估算 Prompt。
- 沙箱内置浏览器认证地址。
- `gis-map-dev` 与 `connect-blade-agent-frontend` 内置 Skill。
- Vite 开发代理。
- `/config.json` 的浏览器、curl 和未来其他 Blade 前端消费者。

### 输入形态

- 新环境变量、空白字符串、完全缺失，以及只存在旧变量时的明确拒绝。
- 根域 URL、带子路径 URL、尾部 `/`、非法 scheme、账号信息、query、fragment。
- 有效文件、缺失文件、非法 JSON，以及共享文件中 BA 不消费的服务名和顶层字段。
- production 与非 production 的无文件模式。
- 无请求来源、HTTP/HTTPS、默认端口/显式端口、IPv4/IPv6 与反向代理转发来源。
- 内部与公开地址不同、公开地址缺失、运行中原子替换公开文件。

## 测试策略

- Python 单元测试覆盖新变量契约、旧变量拒绝、严格校验和生产缺配置失败。
- Server 测试覆盖 `/config.json`、启动期坏配置、缓存头及 SPA 不吞路由。
- 静态配置测试覆盖 cluster/mess Nginx 文件 alias 和入口 HTML 缓存头。
- agent-client 测试覆盖 URL 自定位、失败降级、服务路径拼接与非法 payload。
- 运行受影响的 license、registry、Blade OS、应用发布测试。
- 运行 Python lint、agent-client test/typecheck、Web typecheck/build。

不为纯文档或常量增加测试；上述测试用于保护地址边界和浏览器泄漏风险，具备真实回归价值。

## 安全考虑

- `endpoints.json` 本身就是部署器生成的公开产物；部署器不得把内部 URL、token 或其他
  私密配置写入该文件。BA 不把内部环境变量投影到生产文件。
- 公开 URL 禁止账号信息、query 和 fragment，避免凭据进入日志、Referer 或前端链接。
- 生产环境不从内部表自动投影，避免暴露 Docker DNS 名称和内部拓扑。
- 本阶段不触碰鉴权、Cookie 和 CORS，避免把地址重构扩大成安全语义变更。

## 不做什么

- 不修改其他仓库和部署模板。
- 不实现 HTTPS、证书、反向代理、issuer、Cookie 或 CORS。
- 不修改软件工厂预览、`{HOST}`、端口映射和通配符域名。
- 不新增数据库表、后台任务、状态机或运行时环境开关。
