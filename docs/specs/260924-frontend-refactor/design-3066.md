# 子项 9（#3066）：按请求基线补 Go 聚合接口与事件载荷

依据：`baseline/requests-baseline.md`（S1–S4，前端 `12ad8df4b` / `33bdfbe8c`，box 后端 `2610.0.1`）。下文引用的数据都来自该文件对应场景的接口表。

## 1. 基线里前端单独消不掉的请求

先把 S1 的 23 个 `/api` 请求按「谁在服务、能不能在 Go 内合并」分类：

| 请求（S1 次数） | 服务方 | 结论 |
| --- | --- | --- |
| `GET /api/user/preferences/{key}` ×5 + `GET /api/users/me/preferences/sandbox.persistent_default` ×1 | Go（`userprefs`） | **合并**：同一张表、同一个用户，逐 key 读是纯粹的碎片请求 |
| `GET /api/config/public` ×3 | Go（缓存 blade-oauth 结果） | 不合并，见 §3.1；3 次是 box 环境 503 后的重试 |
| `GET /api/users/me/config/logos` ×1 | Go（代理 blade-oauth） | 不合并，见 §3.2 |
| `GET /api/auth/me`、`/api/users/me/profile`、`/api/config`、`/api/config/models` 各 ×1 | Python | 不合并，见 §3.2 |
| `GET /api/sessions` ×2、`GET /api/chat-groups` ×2、`GET /config.json` ×2 | Go / Python / 静态 | 前端重复发起，归 #3060 / #3065 的请求治理，不需要后端能力 |
| `POST /api/site-visits`、`GET /api/scenarios`、`GET /api/skill-store/stats` | Go / Python | 各自一次，页面自身需要，不合并 |

偏好碎片在其他场景同样存在：S2 有 7 个（多一个 `ui.hide_todo`），S3 在 45.2s 因 60s 过期各重拉一次 `ui.hide_todo`、`ui.nav_store_group`，S4 有 1 个 `ui.hide_todo`。

S2–S4 其余请求是按会话展开的（`/api/sessions/:id`、`turns`、`ls`、`app-mirror/health`、`check-skill-file` 等），重复部分来自前端多个 queryKey 与订阅应答（归 #3060）；去重后每个都是不同后端能力（多数在 Python），不在本子项候选内。

## 2. 做哪些

### 2.1 批量读偏好：`GET /api/user/preferences?key=a&key=b`

- Go 实现（`ba/internal/server/user_preferences.go`、`host/userprefs`），一条 `SELECT ... WHERE user_id=? AND "key" IN (...)`，不回调 Python。
- 必须显式列出 key，响应 `{"values": {"a": "…", "b": null}}`，没存过的 key 为 `null`，值原样返回（与逐 key 路由一致，`sandbox.persistent_default` 也不做布尔归一，由调用方判断 `=== "true"`）。**不提供「返回全部」**：`user_preferences` 表里还存着 `daemon.key` 这类设备密钥，批量全量读取会把它们带进页面缓存。
- key 为空或超过 50 个返回 422。旧的逐 key 路由保持不变（I2）；Swagger 在 `routes/go_schema.py` 声明；nginx 路由由 `make -C ba` 重新生成。
- 前端：启动期用到的 7 个 key（`preferred_model`、`llm.model_thinking_preferences`、`ui.nav_store_group`、`ui.hide_todo`、`ui.notify_task_done`、`ui.notify_task_done.system`、`sandbox.persistent_default`）合成一个查询 `["user-preferences"]`，staleTime 60s（与原来 `ui.hide_todo` / `ui.nav_store_group` 一致）。React 消费方用 `select` 取各自的 key；非 React 消费方（任务通知、`config-store`）走 `fetchQuery` 复用同一份缓存与在途请求。写入仍走逐 key 的 PUT，成功后合并进这份缓存。
- 设置对话框打开时的逐项读取、`runtime.default` 这类按需读取不在基线里，保持原样。

预期：S1 偏好 6→1、S2 7→1、S3 2→≤1、S4 1→0。

### 2.2 事件载荷（只增字段，供 #3060 / #3065 消费）

| 事件 | 新增字段 | 来源 |
| --- | --- | --- |
| `session:created` | `session`：与 `GET /api/sessions` 列表项同形的会话对象 | 广播前在线程里读一次会话并序列化（会话创建不是热路径，读取放 `asyncio.to_thread`，不阻塞 event loop）；读不到时只发 `session_id`，与旧载荷相同 |
| `workspace:changed` 原始事件 → 投影 `workspace_changed` | `paths`：本次工具改动的文件（相对工作区的 POSIX 路径） | `Write` / `Edit` 在工具结果 metadata 写 `changed_paths`；Bash、技能、切换工作区等不知道具体文件的工具不带，消费方按「未知 = 整体失效」处理。Python / Go / TS 三个投影构建器同步透传 |
| `workspace:files_changed`（文件轮询） | `file_paths`：两次快照之间变化的路径（目录带尾部 `/`） | 比对放进原有的 `to_thread` 快照函数里做，不增加 event loop 上的计算；超过 100 条不带该字段，消费方整体刷新 |

前端本 PR 只做数据层接线：`agent-client` 的类型、TS 投影构建器把 `paths` 带进 `ProjectionUpdate`、`AgentSession` 的 `workspaceChanged` 事件带上 `paths`。按路径精确失效、`session:created` 直接写缓存由 #3060 / #3065 实现。

### 2.3 顺带修正：公开配置失败后每次挂载都重拉

S3 里 `GET /api/config/public` 60 秒 18 次、全部 503：查询处于错误状态时，每个新挂载的 `usePublicConfig` 都会触发重拉（react-query 的 `retryOnMount` 默认开）。改为 `retryOnMount: false`，失败后的恢复只由已有的 5 分钟轮询 owner 负责。健康环境下行为不变。

## 3. 不做哪些

### 3.1 `/api/config/public` 的 503 不是 Go 代码缺陷

box 上 `box-ba` 日志为 `public config: Agent config is unavailable: invalid character '<' looking for beginning of value`。只读排查：

- `box-bo` 镜像是 blade-oauth `v2610.0.0-beta.12`；`GET http://127.0.0.1:19100/api/v1/config/public?service=agent` 返回 `200 text/html`（blade-oauth 的 SPA 兜底页），任意不存在的 `/api/v1/*` 路径同样如此。
- 该接口由 blade-oauth #176（`61d9acc`）加入，首个包含它的版本是 `v2610.0.0-beta.14`；`beta.12` 不包含。

结论：box 的 blade-oauth 版本早于 blade-agent `2610.0.1` 要求的版本，是部署环境问题。Go 把上游不可用报成 503 是既定语义；为旧版 blade-oauth 加降级属于向前兼容，按仓库规则需要先确认，本 PR 不做。前端侧的放大（S3 的 18 次）由 §2.3 处理。

### 3.2 不做 `GET /api/bootstrap`

issue 候选里 bootstrap 要聚合当前用户、profile、偏好、`/api/config`、`/api/config/public`、logos、模型目录。逐块看：

- 当前用户（`/api/auth/me`，带管理员判定与 PAT 同步副作用）、profile、`/api/config`、`/api/config/models` 都在 Python。Go 聚合它们只能回调 Python：Python 的请求数与负载不变，只把浏览器侧的 4 个并行请求换成 Go 侧的 4 个串联依赖，bootstrap 的耗时还会被最慢的一块（模型目录）拖住。需求 6 的目标是降低后端尤其 Python 的负载，这一项没有收益。
- `/api/config/public` 是匿名接口，登录页也要用，冷启动在身份确认前就发出；放进登录后的 bootstrap 反而推迟品牌外观。
- 去掉上面几块后，bootstrap 只剩「偏好 + logos」，比 §2.1 只多省 1 个请求，却要多一个接口和一套前端分发逻辑。

因此只做 §2.1 的批量偏好。`main.tsx` 的 `/api/config` 冷启动只发 1 次，不改（#3059 同时在改该文件）。

### 3.3 不做软件工厂聚合

基线 S1–S4 不含软件工厂场景（工厂截图也未纳入基线），`AppDevPage` 的 N+1 与服务状态轮询没有实测数据。按「未被数据支持的不做」，本 PR 不加接口；建议 #3063 开工时先录工厂场景的请求基线，确认后再补 Go 聚合。

## 4. 兼容与验证

- I2：旧接口、旧事件字段全部保留，只新增接口与字段；main 基线前端连本分支后端不受影响（新字段被忽略）。
- 新接口在 Swagger（`/openapi.json`）中可见，由 `tests/test_go_schema*` 类测试覆盖。
- 验证：`go test ./...`（`ba/`）、相关 pytest（偏好路由声明、投影构建器、会话广播、文件轮询）、`agent-client` / `apps/web` vitest、`pnpm typecheck`、`pnpm lint`、e2e-sdk、一致性夹具；请求基线用本地后端（mock 鉴权）+ 生产构建跑 S1，与 main 同环境对比。
