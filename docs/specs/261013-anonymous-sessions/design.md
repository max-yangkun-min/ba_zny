# 匿名会话设计

## 边界

创建仍使用现有用户认证。创建请求新增 `anonymous: true`。访客链接为 `/anonymous/{uuid}`；SDK 使用 `client.forAnonymousSession(id)` 得到只持有会话访问凭证的客户端。UUID v4 同时是访问秘密，转发链接即转交该会话权限。

资源身份使用 `anonymous-{uuid}`，既有按用户隔离的持久沙盒、HOME、端口、文件链路因此天然变成每会话独立。新表 `anonymous_sessions(session_id, created_by)` 明确登记匿名模式及创建者；不能仅凭 UUID 格式开放访问。普通会话 schema 和 ID 不变。匿名会话关闭个人记忆、不绑定分组/父会话/daemon，不复制个人资源。允许显式提供会话配置；显式分享的 Solution 内容属于该会话。

## 鉴权与模型

客户端根据 UUID 构造 `ba-anonymous-{uuid}` 会话凭证，REST Bearer、下载 query token 和 Socket.IO 使用相同凭证。服务端查询匿名登记及资源身份，并限定到指定会话的聊天/文件接口；用户、管理、创建、插件配置、跨会话复制等入口拒绝。Socket 网关同样限定事件及会话 ID，批量订阅逐项校验。该凭证不具备用户身份，不可用于创建会话或请求用户资源。

创建者仅保留在服务端审计和模型调用链。LLM current_user provider 的服务端凭证由创建者解析，禁止注入沙盒；沙盒 CLI 只得到本会话凭证。Go 本地鉴权不得转发 Python；Python DB/文件工作使用线程卸载。证书校验继续生效。

## 入口与消费者

覆盖 Go HTTP 历史/详情/文件、Python 剩余会话路由、Socket.IO 及 Go runner 流式访问；Go/Python 的 HOME 路径解析都绕过匿名身份的 Blade OS 用户映射。Web 桌面与移动首页共用创建按钮，匿名链接页消费 SDK ChatView，不依赖登录资料和侧栏。SDK 创建请求及 Python SDK payload 保持一致。

## 验收与非目标

验证未认证创建拒绝、UUID 注册鉴权、跨会话/用户级资源拒绝、socket 批量订阅隔离、独立 HOME、创建者 PAT 不进入工具环境、重启恢复、SDK 类型和 Web 生产构建。真实 Docker/浏览器验收记录实际可用环境，不能以 mock 代替。

本 PR 不做：匿名 daemon/native、回收期限、公开匿名创建、账号匿名化、个人资源继承、公开列表、发版和部署。沙盒及数据暂不自动删除；匿名容器跳过自动空闲回收，暂不自动停止或删除。

## 创建上限与主动删除

每账号最多保留 6 个匿名会话，不自动删除。创建达到上限返回 409，并提示创建者在管理列表删除旧匿名对话。SDK 提供创建者认证的列表及删除接口；访客会话凭证不可访问。计数与登记通过 SQLite 写事务或 PostgreSQL 按创建者的事务 advisory lock 串行执行。删除在既有 Go history writer 锁下停止执行、清理独立容器/HOME/端口后删除会话及登记，取消请求不会中断已开始的清理。清理失败保留登记和名额，可重试。初始化失败如已登记，也先走同一删除边界；失败则保留记录供创建者清理。

审查补充：匿名主动删除和初始化失败清理复用 `delete_session_owned`，连同队列、运行环境和搜索投影清理一起在取消安全的任务中完成。按账号认证的模型在分配会话前校验 runner 同一持久 PAT authority，无有效记录返回 422；固定凭证模型不要求账号 PAT。相关创建/daemon/MCP/看板删除回归 100 项通过，匿名组额外覆盖队列/env 清理和持久凭证校验。

### 创建失败的资源边界

| 登记状态 | 可能已有资源 | 失败清理 |
| --- | --- | --- |
| 未登记 | 独立 HOME、工作目录、技能目录；尚未分配端口或初始化沙盒 | 既有创建回滚删除会话状态，再删除该 UUID 的 HOME；HOME 准备也在同一取消安全清理范围 |
| 已登记 | HOME、端口、持久沙盒 | 公共 `delete_session_owned`；owned teardown 成功后才删除登记并释放名额，失败保留记录供重试 |
| 创建成功 | 独立会话资源 | 保留至创建者主动删除，不自动回收 |

### 文件主动内容

匿名凭证不能使用原生 MIME 的 `serve` 入口。`files` 的 SVG 等原生文件响应使用 CSP `sandbox`（无 scripts、无 same-origin）和 `nosniff`，避免匿名写入者的内容借用查看者的 BA 登录态。媒体入口只允许检测出的位图原生展示，其余按 attachment 下载；Solution 文件为纯文本/JSON，目录导出为附件。第一版匿名主动内容提供下载，不提供同源 HTML 应用展示。

### 公开投影与会话内操作

匿名链接具有本会话聊天和沙盒写入权限，不能读取账号配置。Go/Python 详情不投影 `env`，capability 不开放 owner-only `configuration`。创建者显式提供的 env 仍进入共享沙盒，持链接者拥有代码执行权限，因此 env 不能当作对访客保密的凭据存储；创建者模型凭证始终留在后端。

允许精确的 `PUT turns/{entry}/feedback` 会话内评分。第一版明确拒绝 `app-dev` Solution 的匿名创建，避免软件工厂端口和发布操作在创建成功后才失败。SDK 自动创建匿名会话后，面板内 REST 操作也使用同一个 scoped child client。

当前匿名页使用 SDK `LightComposer` → `components/ChatInput`，不是 `rich-input/ChatInput`，不查询账号模型目录。无需新增模型提供器。

匿名子客户端保留指令中间件，调用时提供可选的 `{ anonymousSessionId }` 范围信息。扩展的账号后台通道不能发送匿名命令；遇到该范围使用子客户端自己的 `send`，不借用账号凭证、页面上下文和接管状态。普通中间件仍按原来的三个参数调用。
