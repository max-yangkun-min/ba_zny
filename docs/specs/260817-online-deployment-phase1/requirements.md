# 需求文档

## 简介

本阶段只改造 Blade Agent。目标是把 BA 内部调用其他 Blade 服务的地址和 BA
前端跳转其他服务的地址，从散落的环境变量、固定端口与浏览器主机名推导，收敛为
统一的服务名查表机制。

本阶段不启用 HTTPS，不修改 OAuth issuer、Cookie、CORS、反向代理和软件工厂
通配符预览。部署环境必须先提供新地址契约，再升级 BA；代码不兼容旧地址变量。

## 需求

### 需求 1 - 后端内部服务地址

**用户故事：** 作为 BA 运维人员，我想用统一的环境变量声明 BA 到其他 Blade
服务的内部地址，以便未来调整主机或端口时不修改业务代码。

#### 验收标准

1. BA 后端应该只从 `BLADE_SERVICE_HUB_URL`、`BLADE_SERVICE_OS_URL` 和
   `BLADE_SERVICE_OAUTH_URL` 读取对应内部地址。
2. 当只配置旧的 `BLADE_HUB_URL`、`SKILL_REGISTRY_URL`、`BLADE_OS_BASE_URL` 或
   `BLADE_OAUTH_URL` 时，BA 应该视为新地址未配置，不得回退读取旧变量。
3. 当服务地址未配置时，必需依赖应该抛出 `ServiceNotConfigured` 或阻止启动；可选
   集成功能应该明确返回未配置状态，不得根据主机名和固定端口构造地址。
4. `BLADE_API_URL` 应继续只表示沙箱或 daemon 回连 BA 的运行时地址，不得被服务
   地址表替换。
5. `BLADE_AGENT_SERVICE_URL` 应继续只表示多实例 BA 的实例路由地址，不得改名为
   `BLADE_SERVICE_AGENT_URL`；后者属于平台服务表，两者语义不同。

### 需求 2 - 浏览器公开端点配置

**用户故事：** 作为 BA 前端用户，我想让页面从当前 origin 的 `/config.json`
读取其他 Blade 服务的公开地址，以便同一份构建产物部署到不同拓扑。

#### 验收标准

1. 当 `/etc/blade/endpoints.json` 存在时，`GET /config.json` 应返回文件中经过
   校验的公开配置；BA 不应再增加可覆盖该固定挂载点的环境变量。
2. `/config.json` 应包含 `services` 对象；BA 识别的服务名为 `os`、`hub`、`agent`、
   `oauth`、`llmGateway`、`gitea`。同一份平台文件中的其他服务或顶层字段应原样保留，
   BA 不消费也不为未来字段预先定义语义。
3. 服务地址必须是无账号信息、无 query、无 fragment 的完整 HTTP(S) URL；配置无效
   时 BA 应启动失败或明确返回配置错误，不得静默使用部分配置。
4. `/config.json` 和 BA 入口 HTML 应返回 `Cache-Control: no-store`；带 hash 的静态
   资源继续使用 immutable 长缓存。
5. 当生产环境缺少公开端点文件时，BA 应该启动失败，不得投影内部地址或返回空配置。
6. 当非生产环境没有配置公开端点文件时，BA 可以把显式配置的服务地址投影为开发
   配置，并记录开发警告。
7. FastAPI 直出时，`/config.json` 应由 BA 后端匿名提供；`cluster_mode` 和
   `mess_mode` 的 Nginx 应按原方案直接 alias 同一挂载文件，不经过 gateway 或 BA
   upstream，SPA fallback 不得把它改写成 HTML。
8. 当 `cluster_mode` 或 `mess_mode` 由 Nginx 直接服务入口 HTML 时，直接访问和 SPA
   fallback 都应该返回 `Cache-Control: no-store`。

### 需求 3 - 前端统一消费

**用户故事：** 作为 BA 前端开发者，我想通过公共客户端能力按服务名读取地址，以便
不同页面不再各自实现地址推导。

#### 验收标准

1. `@blade-hq/agent-client` 应提供加载、校验和解析平台端点的公共能力。
2. BA 前端启动时应完成端点配置加载；加载失败不得阻断 BA 自身聊天功能。
3. BA 自己的 REST 和 Socket.IO 应继续走相对路径或既有 `backend_url`，不得读取
   `services.agent` 替代。
4. 当 `services.os` 存在时，“服务管理”入口应跳转到该地址；不存在时应该隐藏入口，
   不得根据当前 hostname 推导 Blade OS 地址。
5. 当 `services.hub` 存在时，BladeHub 引导应展示可访问地址；不存在时应该明确显示
   未配置，不得显示 localhost 或固定端口链接。

### 需求 4 - 公开 BA 地址的单一消费入口

**用户故事：** 作为软件工厂应用的使用者，我想让 BA 注入应用分析脚本的回调地址来自
公开端点表，以便浏览器不会收到沙箱或内部网络地址。

#### 验收标准

1. 当公开端点文件包含 `services.agent` 时，应用分析注入应使用该地址。
2. 当公开端点文件没有 `services.agent` 时，应用分析应该保持关闭，不得回退读取
   `BLADE_PUBLIC_API_URL`。
3. 沙箱 CLI 的 `BLADE_PUBLIC_API_URL` 是独立的运行时回连契约，本阶段不修改它，
   也不得把它当作浏览器公开端点使用。

### 需求 5 - 范围限制

**用户故事：** 作为交付负责人，我想让本次 PR 保持在 BA 阶段一范围内，以便它可以
独立评审和上线。

#### 验收标准

1. 本次不得修改其他 Blade 仓库或线上部署配置。
2. 本次不得修改 HTTPS、证书、OIDC issuer、Cookie、CORS 或 WebSocket 代理策略。
3. 本次不得修改软件工厂 `{HOST}` 预览地址、通配符域名或动态路由。
4. 部署器把当前 IP:port 原样写入新变量和 `endpoints.json` 后，升级 BA 的用户可见
   行为应与升级前一致；未准备新契约的旧部署不在兼容范围内。
