# 全栈去过度设计与脆弱机制简化方案

关联 Issue：[#4647](https://github.com/blade-hq/blade-agent/issues/4647)
设计基线：`e5181a05c`（`main`）
交付组织：**同一分支 `refactor/codebase-simplification`，按 6 个独立可验证的原子切片各 1 个实现 commit，整体汇总为 1 个 PR 交付**。

---

## 0. 核心诊断与反过度设计铁律（最高优先级约束）

近期代码库多处模块演化出了典型的“精密发条装置（Clockwork）”反模式：用前置强门禁和多表状态机防御假想风险、把单一概念拆跨 Go/Python 两套存储再靠循环内部 RPC 粘合、重构只加新层不删旧层。一旦遇到真实世界的微小偏离（2 秒网络抖动、内网网关无 `/models` 接口、双端续聊、自签证书、出海代理），整个链路直接锁死或静默损坏。

**所有评审与编码实现必须无条件服从以下 6 条铁律（违反任意一条即退回重写）：**

1. **只做减法与直连，严禁新增库表、状态枚举列或内部 RPC**：本期禁止新建任何 SQL 表或 Alembic 迁移（废弃旧表直接停止读写，不在本期做无收益的高风险删表迁移）、禁止新增任何两阶段状态位（如 `started`/`notified`、`cleanup_state`）、禁止新增任何 Go↔Python 内部 HTTP 接口、禁止新增环境变量或版本协商开关。
2. **用“幂等单步操作”替代“状态机门禁”**：防重一律复用现成唯一键（如 `chatqueue` 的 `client_request_id`、SQL `ON CONFLICT`、文件系统 `missing_ok`）；临时故障（Redis 超时、上游 `/models` 超时、会话仍在运行）一律保留待下次重试或回退读缓存快照，**严禁写入无自动恢复出口的永久死锁状态（如 `BLOCKED`、不可手动清除的 `unhealthy`）**。
3. **严禁在慢网络 IO 期间持有数据库事务或跨用户全局锁**：远程 HTTP / MCP / LLM 探测期间不得持有 `sql.Tx` 或跨用户 `asyncio.Lock`。
4. **严禁手写微型语法解析器或字符串拼接猜测来拦截智能体/用户**：遵循 `Context, not control`，只守真正的平台安全不变量（跨租户隔离、凭据安全、宿主机回环与云 Metadata SSRF）。
5. **删干净退出路径，不留僵尸双写**：被替代的旧函数、空转 RPC、零调用文件在同一切片内直接删除，不得保留死分支。
6. **与在途 PR `#4646`（`feat/app-mcp-session-continuity`）保持兼容**：不改动 `#4646` 重度修改的 `apps/personal-agent/server/{blade,delegation,engine,execution-context,ledger}.ts` 主循环，保留 `actiongate` 的轻量 `bind` / `executionOrigins` 接口契约，确保两个 PR 合入互不破坏。

---

## 1. 必须守住的真实平台不变量

- **I-SSRF（出站安全底线——范围明确限定为 BA 自身出站拨号 + URL 主机黑名单）**：
  1. **BA 自身拨号边界**：直连模型或拨向用户显式配置的代理时，`DialContext` / Python 拨号守卫拒绝 BA 所在机器的回环/未指定地址、容器宿主机别名（`127.0.0.0/8`、`::1`、`0.0.0.0/8`、`localhost`、`*.localhost`、`host.docker.internal`、`gateway.docker.internal`）及链路本地/云 Metadata（`169.254.0.0/16`、`fe80::/10`）。运维通过进程环境变量配置的代理属于受信基础设施，可部署在本机 sidecar。此时仍静态校验用户提供的模型主机。
  2. **请求目标静态校验**：对用户填写的 `base_url` 与 `proxy_url` 做 URL 主机黑名单校验（拒绝上述本机别名与回环/Metadata IP 字面量；直连模式下由拨号守卫校验解析结果；经代理转发时，远端代理之后的解析与可达范围由该代理自身承担，BA 不做代理侧二次目的地址证明）。
  3. 绝不向个人模型服务发送平台内部身份头（`x-user-id`、`x-eval-*`、平台 PAT）。
- **I-SECRET（密钥不外泄）**：个人模型 API Key 落盘必须使用服务密钥派生的 HKDF + AES-GCM 加密，公开 API 永远只返回 `api_key_configured: bool`，不回传明文。
- **I-PA（#4132 I1–I5 与规则/记忆授权边界）**：保持可靠投递、运行期续聊、幂等回执、实时/历史终态一致与请求归属；`SETTINGS_WRITE_TOOLS` 与 `user_memory` 写入仅对具备本人（`owner`）来源证明的执行开放，外部事件不得篡改规则或记忆。
- **I-STREAM-HISTORY（流式与历史一致）**：WebSocket 实时流与 REST `/turns` 历史投影产出一致的 `TurnProjection` 结果；`GET /api/version` 保持免鉴权公开可读；Python 热路径不阻塞 asyncio event loop。

---

## 2. 架构简化总览

```mermaid
flowchart TB
  subgraph Before["简化前：多层精巧零件与跨服乒乓"]
    direction LR
    B1["BYOK: Python user_preferences + Go personal_models 双表<br/>+ 6 个循环 RPC + 禁代理/丢 Header/禁自签证书"]
    B2["Connector/PA: 远程 MCP 期间持 PG sql.Tx<br/>+ 每轮 3s 拉静态 guide.json + 精确 scope 字符串锁"]
    B3["Board: 5 层状态机 + Redis 2s 超时即永久 BLOCKED<br/>+ started/notified 双标记崩溃丢通知"]
    B4["Runtime: 每次 Bash 空转 RPC + 5 次全文件 SHA-256<br/>+ 多 MB 历史塞进 PG Finalizer 行"]
    B5["Web/SDK: history_busy 文件锁探测压缩对账<br/>+ HomeInput/ChatInput 双编辑器 + 首屏静态拉 7500 行"]
  end

  subgraph After["简化后：单一事实源 + 幂等直连"]
    direction LR
    A1["BYOK: RuntimeProviderSpec 单点存加密 Key<br/>+ 支持系统/自定义代理、自定义 Header、SSL 开关、免密模型"]
    A2["Connector/PA: 无状态调用零 DB 事务<br/>+ 本地读静态 guide.json + 状态驱动补授权"]
    A3["Board: chatqueue client_request_id 单步幂等通知<br/>+ 幂等清理遇忙重试、永不打入死状态"]
    A4["Runtime: 删空转 RPC + 单次哈希校验<br/>+ Finalizer 只存 (branch_tip, log_seq) 轻量指针"]
    A5["Web/SDK: 普通/手动压缩持久落盘去锁探测<br/>+ 复用统一编辑器 + 卡片/轨迹按需 lazy 加载"]
  end

  Before ==> After
```

---

## 3. 六个原子实施切片设计

### 切片 1：`refactor(models): 合一个人模型存储、放开代理解除人为门槛并修复配置链路`

#### 3.1 解决的问题与现存缺陷
1. **双库分裂与重封死结**：配置存 Python `user_preferences(key="llm.runtime_config")`，密钥单存 Go `personal_models` 表且 AAD 绑死 `[user, id, base_url, 首个model]`，衍生出 6 个跨进程同步 RPC（`metadata`/`resolve`/`delete`/`reseal`/`upsert-key`/`check-url`）。
2. **人为网络壁垒**：`personalModelHTTP` 将 `Proxy` 置 `nil`（不支持环境变量代理也无代理配置）、忽略 `VerifyTLS`（自签证书 HTTPS 必败）、`client.go:L464` 整包丢弃用户配置的 `req.Headers`、`url.go:L25` 禁 `?query` 参数、禁一切 HTTP 重定向。
3. **当前 `main` 上的 7 处直接损坏**：
   - `user_model_config.py` 用 `async def guarded` 去 `await` 同步函数 `list_model_candidates` / `test_model_config` 且误读 `body.service`，点「读取可用模型」和「测试连接」100% 报 500（且 `POST /providers` 漏做地址校验存在 SSRF 缺口）；
   - 免密钥模型（`auth_mode="none"`，如内网 Ollama/vLLM）保存后运行 100% 报错拒绝；
   - `PersonalModelsPanel.tsx` 把「最大回复长度 8192」写进了 `context_window`，导致首轮对话因系统提示词接近 8k 直接报“上下文上限不足”；
   - `admin_model_config.py` 中个人模型 `api_key_configured` 恒为 `False`，探测/测试发空密钥；
   - `personal_models.configured_profile` 漏传 `supports_vision`、`supports_reasoning`、`provider_headers`，图片开关取消勾选仍恒为 `True`；`sessions.py` 的 `context-stats` 仍读旧表写死的 `8192`；
   - 普通用户点「详细配置」进入 4,600 行三栏开发者工作台，点自动检测/预览硬编码调 `/api/admin/model-config/*` 必得 403（管理员点个人模型应用探测更会误覆写全局平台配置）；
   - `admin_model_config.py:L748` 被标 `unhealthy` 后管理员手动拨开关启用被静默改回 `False`；`chat_input_model.go` 发消息入队同步调 `FreshPayload` 等远程 `/models`；首页旧 `preferredModel` 失效时不回退 `defaultModel`。

#### 3.2 极简实现设计
1. **单点加密存储，彻底砍掉跨服务密钥表调用**：
   - 在 `RuntimeProviderSpec`（`server/src/blade_agent/server/runtime_model_config.py`）增加可选字段：`encrypted_api_key: str = ""`、`proxy_url: str = ""`、`verify_ssl: bool = True`。
   - 新增约 30 行独立小工具（Python `cryptography.hazmat.primitives.ciphers.aead.AESGCM` + `HKDF(SHA256, info=b"blade-agent/personal-model-key/v2")`，密钥源自现有 `service_auth._load_or_create_key()`），**AAD 仅绑定 `f"{owner}\0{provider_id}".encode()`**（改 `base_url` 或增删模型无需 `reseal`！）。
   - 用户侧保存服务商时，若有新 `api_key` 则加密写入 `encrypted_api_key` 并清空明文 `service_config.api_key`；`_service_response` 返回 `api_key_configured = bool(config.api_key or provider.encrypted_api_key)`；`_catalog_auth` 与 `personal_models.resolve_profile` 直接本地解密取得密钥（`auth_mode == "none"` 时允许空密钥直接运行）。
   - Python 会话后台 LLM 与 `/api/llm/chat/completions` 对个人模型直接用解密出的 `(base_url, api_key, proxy_url, verify_ssl, headers)` 走受本机/Metadata 拨号守卫保护的 `httpx` 客户端，不再绕道 Go `/api/internal/runner/personal-models/{user}/{id}/chat/completions` 代理。
   - **直接删除**：`ba/internal/host/personalmodels/`、`ba/internal/server/personal_models.go`、`ba/internal/host/userprefs/personal_models.go`、`runtime_config.go:L329` 无用查询、`go_schema.py` 中已废弃的 `personal-models` 声明（同步刷新 `python_routes.json`）。
2. **网络与代理松绑（只守 I-SSRF 底线）**：
   - URL 校验（Go 与 Python 同口径）：允许 `http://` 与 `https://`、任意合法端口、私网 IP、路径与 `?query` 参数；仅拒绝指向本机回环/容器宿主机别名与 `169.254.0.0/16` / `fe80::/10` 的目标主机及 `proxy_url` 主机。
   - Go `ba/internal/runner/llm/client.go` & `personal_transport.go`：
     - `Req` 支持传递 `ProxyURL string`；`personal_transport` 在未指定 `ProxyURL` 时默认使用 `http.ProxyFromEnvironment`，指定时使用该代理（校验代理地址非本机/Metadata，且直连或非代理目标仍过 `dialPersonalModel` IP 校验）；
     - 遵循 `req.VerifyTLS`（支持全局 `SSL_VERIFY=false` 及 Provider `verify_ssl=False`）；
     - 保留发送 `req.Headers` 中用户配置的自定义请求头，仅对 `PersonalModelAuthMode` 跳过注入平台内部 `x-user-id` / `x-eval-*` 头；
     - 允许最多 5 次 HTTP 重定向，跨域重定向自动剥离 `Authorization` 请求头。
   - Python 侧对用户自定义 `base_url` / `proxy_url` 发起的 `/candidates`、`/test` 及后台请求统一经过同一个校验本机/Metadata IP 的 `httpx` helper，并补齐 `POST /providers`、`PUT /providers/{id}` 的地址校验（去掉 `user_model_config.py` 错误的 `async def guarded` 包装，改用正确的同步/异步适配或在路由入口直接校验）。
3. **表单、复用与准入简化**：
   - `personal_models.configured_profile` 补齐 `supports_vision`、`supports_reasoning`、`provider_headers`、`verify_ssl`、`proxy_url`；`sessions.py` 的 `context-stats` 直接从 `configured_profile` 读取 `context_window`。
   - `PersonalModelsPanel.tsx`：
     - 字段明确拆分为「上下文窗口（tokens，默认 `128000`）」与选填「最大回复长度（tokens，对应 `max_tokens`）」，增加折叠的「网络与高级设置」（代理地址 `proxy_url`、自定义请求头 `Key: Value` 或 JSON、跳过证书校验开关）；
     - 读取候选模型后**默认不自动全选**（提供快速筛选勾选），后端新增单个原子保存端点（或在 `POST /providers` 支持同时附带初始 `models` 列表与 `api_key`）一次请求完成创建，废除前端 `for` 循环 N 次 POST + 额外 `writeKey`；
     - 对普通用户下线 `/settings/models/:providerId` 三栏开发者调试页入口与路由（保留行内编辑常用项）；管理员 `ModelConfigPanel.tsx` 移除 `refetchInterval: 3_000`。
   - `admin_model_config.py`：管理员手动传 `enabled=True` 时清除旧 `unhealthy` 阻断；上游无 `/models` 接口时允许保存 Provider 并手动添模型；`ba/internal/server/chat_input_model.go` 入队模型校验改用 `Payload`（允许复用缓存并后台刷新，不在发消息时同步卡等远程 `/models`）；修复 `internal_runner.py:_user_model_options` 每次新建临时 `ModelCatalogService()` 的问题；前端 `resolve-model.ts` 在 `!activeSessionId`（首页）且 `preferredModel` 不可用时自动回落 `defaultModel`。

#### 3.3 本切片严禁做什么
- 严禁新建加密密钥库表或保留双写逻辑；严禁对普通用户暴露 `extra_body` / `chat_template_kwargs` 等底层方言调试器。

---

### 切片 2：`fix(connector,pa): 移除连接器远程调用期数据库事务锁并简化规则与记忆容错`

#### 3.4 解决的问题
1. `ba/internal/host/sessionmcp/connector_lock.go` 在最长 150s 的远程连接器调用期间一直占着 PostgreSQL `sql.Tx`，在 `postgresMaxConns=20` 下极易耗尽全站连接池。
2. `ba/internal/host/sessionmcp/connector_guide.go` 要求 `AgentPurpose` 连接启用才返回静态 `guide.json`，PA 每轮对话 3s 超时拉取，一旦超时或未启用工具就静默丢失飞书默认规则变成“只收不回”。
3. PA `connector-cards.ts` 靠精确 scope 字符串相等比对锁死补授权卡片；`push.ts` 每次收 Webhook 同步跨两跳 1.5s 在线核验导致微抖返 503。
4. PA `memory.ts` 硬性 `JOIN messages` 导致双端续聊本人输入写记忆失败，且向无人读取的 `sources` 列无限追加原文；`questions.ts` 在同执行多输入时因 `origins.length !== 1` 抛 409 锁死答问；`actiongate` 残留无消费者的 `Places` / 字节级相等 409 / 用户行锁；`workbench-links-api.ts` 把带密钥 Webhook URL 当普通规则写入 `rules` 表。

#### 3.5 极简实现设计
1. **释放 PG 事务连接（`connector_lock.go`）**：
   - 托管 HTTP 连接器与无状态连接器执行工具时**不开启数据库事务、不加跨会话 DB 锁**；需要互斥保护本地状态进程的沙盒/stdio 连接器改用进程内按 `(user_id, connector_name)` 的轻量互斥锁，落库状态继续由既有 `CredentialRevision` CAS 保护。
2. **静态规则指南本地直读 + 入站推送本地验签**：
   - `ReadConnectorGuide` 直接从内置/已安装连接器目录读取静态 `CONNECTOR.md` / `guide.json`，不再调用 `pluginSources(..., AgentPurpose)` 检查在线启用状态；PA `connector-questionnaire.ts` 在进程内缓存读取成功的静态指南，失败时保留上次缓存而非清空默认规则。
   - `connector-cards.ts`：删除 `cap.scopes === required_scopes` 逐字比对与 `completeCards` 中 `authorize('finish')` 后的 `requirementDetails` 字符串相等 409 拦截，统一以能力 `status === 'available'` 判定完成。
   - `push.ts`：入站 `/api/push/:token` 优先使用本地已持久化的连接绑定信息验签入库；仅当本地无绑定记录或上游明确撤权时才向 BA 核验，不在每条推送热路径做 1.5s 强阻塞。
3. **PA 记忆、答问、工作台链接与 `actiongate` 瘦身（与 `#4646` 正交兼容）**：
   - `apps/personal-agent/server/memory.ts`：校验当前执行具备本人（`owner`）来源证明即可写入（不再要求必须 `JOIN messages` 命中 PA 本地 UI 消息行），停止向 `user_memory.sources` 追加大文本；对存量有效 `logins` 会话补齐本人验证标记避免 30 天旧 Cookie 误拒本人改规则。
   - `apps/personal-agent/server/questions.ts`：`ask_user_questions` 入库时直接记录归属 `activity_id`（同执行多输入时取最近一条已消费输入所属活动），删除 `origins.length !== 1` 抛 409 的死锁分支。
   - `apps/personal-agent/server/workbench-links-api.ts`：不再把带 Bearer Token 的 `hookUrl`/`itemsUrl` 双写成 `rules(source=null)` 普通规则行，改为由 `workbench_links` 表在读取主会话 Context 时直接生成独立 `pa:workbench-links` contribution（读取时顺带忽略/清理历史遗留的同 URL 规则行）。
   - `ba/internal/host/actiongate/`：保留 `/api/action-origins/bind` 的读写契约以兼容 `#4646`，删除生产零调用的 `Resolve` / `ResolveInvocation`、`Places` 序列化、字节级 JSON 相等 409 报错及 `action_owner_locks` 表行锁。

---

### 切片 3：`refactor(board): 用幂等入队与可重试清理替换看板五层结算状态机`

#### 3.6 解决的问题
1. `_agent_board_task_runs.py` + `_board_run_lease.py` 在 Redis 超时（>2s）或短暂收尾间隙返回 `executor_still_running() == True` 时，`_guarded_board_cleanup` 直接抛 `_SessionMovedOn` 把数据库写成永久无出口的 `cleanup_state = BLOCKED`。
2. `_publish_settled_run_effects` 手搓 `origin_notify_started` / `origin_notified` 双标记锁，进程崩溃后恢复扫描删掉 `started` 直接 `return`，外层随即将清理标为 `DONE`，导致父会话通知永久静默丢失。
3. `runner_lifecycle.py` / `runner_business.py` 残留未删的旧 `board:` 恢复分支与新恢复器并发抢表；`_task_run_store.py` 在 `async def` 路由中直接同步跑 SQLAlchemy 阻塞事件循环。

#### 3.7 极简实现设计
1. **废除 `BLOCKED` 死状态与双标记事件锁**：
   - 父会话通知直接复用 `chatqueue` 既有的幂等入队（固定 `client_request_id = f"board-notify:{run.id}"`），已入队则幂等跳过，最后写一条单一 `origin_notified:{run.id}` 记录用于快速短路；彻底删除 `origin_notify_started` 二阶段标记。
   - Worktree 清理（`missing_ok`）与后台任务停止本身幂等：当检测到目标会话仍在活跃执行（或 Redis 瞬时超时未知）时，**仅跳过本次清理留待下一轮后台扫描重试，绝不将 `cleanup_state` 置为 `BLOCKED`**（仅 `pending` / `done` 两态语义，并将历史误标的 `blocked` 视为待重试处理）。
2. **清理旧双轨分支与事件循环阻塞**：
   - 删除 `runner_lifecycle.py` 与 `runner_business.py` 中残留的 `board:` waiter 扫描恢复分支及 `_board_run_lease.py` 中未接线的死代码 `recorded_terminal()`。
   - 将 `_agent_board_task_runs.py` 异步路由中同步调用 `_task_run_store` 数据库事务的路径统一包入 `asyncio.to_thread`。

---

### 切片 4：`perf(runtime): 删除跨语言空转 RPC、重复全文件哈希与巨型收尾数据库载荷`

#### 3.8 解决的问题
1. Go 每次执行完 `Bash` 都将完整输出 POST 给 Python `/internal/runner/enrich-bash-result`，Python 零修改原样返回。
2. 单轮 `PrepareRun` 对 `session.jsonl` 重复计算 4～5 次全文件 SHA-256，且遇到深层 JSON 嵌套直接抛 `RuntimeError` 锁死会话；`run_spec_fields.go` 命中已有 `<sha256>.json` 仍每次全量重读校验并 `fsync` 目录；`frozen_fields.py` 零调用。
3. `ba/internal/runner/consumer/finalization.go` 每轮 `run_end` 把整包多 MB 会话 `Entries` 塞进 `session_pending_finalization.payload` 并用 `WHERE payload = $4` 做多 MB 字符串相等匹配，等待记忆空闲窗口期间反复跨进程传输。
4. `auth_setup.py` 在 PostgreSQL 下仍用单 worker 全局 `_provision_lock` 串行排队 500ms 导致高峰期假性 `503`，且 `/api/auth/me` 在主事件循环同步执行管理员 SQL 写入。
5. `ba/internal/host/replay/` 1,384 行零调用孤岛代码与 `openapi.go` 每请求重拼 3.9 万行 JSON。

#### 3.9 极简实现设计
1. **砍掉热路径无用功**：
   - 删除 Go `ba/internal/runner/tools/dispatch.go` 对 `/internal/runner/enrich-bash-result` 的调用及 Python 对应端点（Go `d.cwdState` 已持有权威 `cwd`）。
   - 删除 `run_prepare.go` 持锁期间冗余的 `ValidateSession` 往返与重复 `ModelChoice`；`run_spec_fields.go` 当目标 `<sha256>.json` 已存在且非空时直接返回，跳过全文件重读与目录 `fsync`；删除零调用的 `host/src/blade_agent/host/sessions/frozen_fields.py` 与孤岛包 `ba/internal/host/replay/`（及 `scripts/gen_replay_golden.py`）。
   - `PrepareHistoryStore`：加载时计算 1 次版本指纹，请求内 `validate()` 仅校验文件 `(st_ino, st_size, st_mtime_ns)` 未变（仅当元数据变化时重算），不再同一请求连算 4 次全文件 SHA-256；单行窄解析触发嵌套深度上限时回退标准 `json.loads` 提取头部字段，绝不锁死会话。
   - `ba/internal/server/openapi.go`：对构建好的 OpenAPI JSON 字节按 `publicSharing` 布尔值做进程内 `sync.Once` 缓存。
2. **`Finalizer` 载荷轻量化**：
   - `finalization.go` 写入 `session_pending_finalization.payload` 改为仅存轻量指针 JSON：`{"v":2,"task":"followup","branch_tip":...,"run_end_log_seq":...,"last_user_ts":...}`（不足 200 字节）。
   - 在 Go `Process()` 内直接按 `last_user_ts` 判断记忆复盘空闲时间窗口，未到期直接跳过不调 Python；到期或需生成标题/建议时，按本地 `session.jsonl` 读取活跃分支消息传给 Python（若表内遇到升级前遗留的旧数组格式行，兼容消费一次后自然清空）。
3. **认证并发解锁与去事件循环阻塞（`auth_setup.py`）**：
   - PostgreSQL 下移除跨用户全局 `self._provision_lock`，改为按 `claims.sub` 的进程内 `singleflight` Future 去重 + 专用线程池 `max_workers=4`（SQLite 模式仍保留串行锁）；将 `_build_me_serializer` 中的 `ensure_admin_from_env_or_bootstrap` 移入 `provision_user` 线程阶段执行，合并 `authenticate_request` 重复的吊销查询。

---

### 切片 5：`fix(tools,cli): 移除违反 Context-not-control 的静态输入拦截与误判门禁`

#### 3.10 极简实现设计
1. **`ba/internal/runner/tools/input_contract.go`**：
   - 删除禁止 `mkdir` 路径含空格的 `mkdirPathWithSpace` 及配套分词器；
   - 修复 `unquotedBackground`：跳过 Heredoc（`<<EOF` / `<<'EOF'` / `<<-EOF`）正文后再检查未加引号的后台 `&`，避免误杀含 `&` 的 HTML/URL/脚本写入；
   - `qwen3.5` 路径空格修复仅对读取/修改既有路径的工具（`Read`、`Edit`、`Ls`、`Grep`）在原路径不存在且去空格路径存在时生效，**从 `Write` 和 `Bash` 中彻底移除**，杜绝新建文件时静默篡改文件名。
2. **`ba/internal/runner/tools/skill_md.go`**：
   - 删除错误的 `skillQuotedNode`（禁止 Mermaid 节点带英文双引号，恰好与合法转义语法相反）以及强制章节名/强制包含 Mermaid 图的硬阻断；仅保留 YAML frontmatter 合法性与 Read 20,000 字符阈值校验。
3. **`builtin/clis/blade-cli/internal/cmd/pocketbase.go`**：
   - `blade db audit`：保留对匿名公开读写（空串 `""`）和文件字段未开 `protected` 的 `block` 阻断；将已登录用户访问规则（`@request.auth.id != ""`）从无条件阻断的 `block` 调整为 `warn` 提醒，避免误杀内部团队共享应用。

---

### 切片 6：`refactor(web,sdk): 持久压缩记录去锁探测、合并首页双份输入框与拔除首屏重包及轮询`

#### 3.11 极简实现设计
1. **压缩生命周期持久落盘，删除 SDK `history_busy` 锁探测对账**：
   - Go runner 在普通自动压缩与手动压缩开始/结束（含 `completed`/`failed`/`interrupted`）时，统一复用经济整理已有的持久 `compaction` 记录格式写入 `session.jsonl`，使其在 `/turns` 投影中直接拥有确定终态。
   - `web/packages/agent-client/src/session/agent-session.ts`：删除历史窗口对齐后专门探测 `history_busy` 的 `syncSessionFromDetail({ fresh: true })` 临时压缩清理状态机与 `ManualCompactionRequest` 伪造 turn 对账逻辑（保留 `GET /api/sessions/{id}` 字段兼容不破坏外部调用方，但不再抢文件锁）。
   - 将 `use-task-dialog.ts`（仅取最后一条助手回复）和 `ChatInput.tsx` 的 `AddContextDialog` 切换至分页 `/turns` 接口；后端 `/api/share/{token}` 直接返回投影好的 `turns`（或兼容字段），删除仅剩这两处调用的 582 行客户端 `web/packages/agent-client/src/shared/projection/history.ts`。
2. **首页输入框复用 `ChatInput` + 建会话原子传入插件**：
   - 改造 `web/apps/web/src/components/home/HomeInput.tsx` 复用 `agent-react` 的 `ChatInput` 编辑器内核（通过轻量插槽传入首页专属的工作空间/模式控件），删除 `HomeInput.tsx` 约 1,000 行重复的 TipTap/补全浮层/语音代码，同步修复首页在无可用模型时发送按钮未禁用的问题。
   - 后端 `POST /api/sessions` 支持可选接收初始 `enabled_plugin_ids` / `disabled_plugin_ids` / `excluded_computers` 并在建会话时一次性写入；前端 `use-create-session.ts` 收敛为「建会话（含插件配置）→ 上传附件（若有）→ 发送首条消息」三步，删除逐个循环启停插件、3000ms `loadDefaultPlugins` 竞速以及 `pending-connectors.ts` 的模块级全局 Promise 挂起器（未配置连接器改为在首页点选时直接弹窗引导配置）。
3. **首屏拆包、拔除无条件轮询与非技术用户 UI 降噪**：
   - `web/apps/web/src/main.tsx`：移除静态全量导入 25 张业务/演示卡片（5,535 行）的入口，改为在 `CardComponentRegistry` 按卡片 `type` `lazy(() => import(...))` 按需加载；`chat-environment.tsx` 将 `DeveloperMessageList`（及 `LatencyWaterfall`）改为仅在切到轨迹视图时 `lazy` 加载；检查生产构建入口 chunk 不再静态包含上述模块。
   - 移除无意义后台轮询：`RightPanel.tsx:L150` 普通会话每 15s 看板轮询（改为 kanban 工具事件驱动刷新，且 `!profile` 加载中不阻塞右侧栏挂载）、`SidePanelApp.tsx:L68` 浏览器扩展每 1.5s 轮询及 `sendFirstMessage` 双重 `connect/dispose`；删除伪响应式 `ui-bridge-store.ts`（统一用 `useComposerChannels`）。
   - UI 降噪：删除 `connector-sections.tsx` 中未实现的 GitLab/Gitea/钉钉 `"敬请期待"` 灰按钮并补齐应用名称与路由跳转；将 `DeviceConnection.tsx` 面向用户的 `"SW" / "SuperWork"` 文案替换为业务语言；将 `SettingsDialog.tsx` 中的 `环境变量`、`API 密钥` 与开发向开关收纳进高级/开发者折叠分组。

---

## 4. 验收矩阵与验证分工

每个切片提交前必须独立通过对应模块的编译、lint 与定向测试，最后在整体 PR 提交前完成跨层联调校验（含 `python_routes.json` 导出一致性、SDK 公共 API 与类型检查、前端生产构建首屏分包核验）：

| 切片 | 关键必测验收项 | 验证命令 |
| --- | --- | --- |
| 切片 1 (Models/BYOK) | ① 免密钥模型、带自定义 `headers`/`?query`/代理/`verify_ssl=false` 模型端到端请求到达；② 本机回环与 `169.254.169.254`（直连与代理）均被拦截；③ 读取候选与测试连接返回 200（不再 500）；④ 默认 `128000` 上下文窗口首轮正常对话，取消图片勾选生效；⑤ 入队不因上游 `/models` 超时拒收消息 | `go test ./internal/runner/llm ./internal/server ./internal/host/modelcatalog` + `uv run pytest tests/test_personal_models.py tests/test_user_model_config.py tests/test_runtime_model_config.py` + Web 单测 |
| 切片 2 (Connector/PA) | ① 慢连接器调用期间不占用 PG 连接池事务；② 未启用 `AgentPurpose` 时仍能读取飞书 `guide.json` 默认规则；③ 双端本人输入可写 `Memory` 而外部事件被拒；④ 同执行多输入后 `AskUserQuestion` 正常回答不报 409；⑤ PA 既有单测全过 | `go test -race ./internal/host/sessionmcp ./internal/host/actiongate` + `cd apps/personal-agent && node_modules/.bin/tsx --test tests/*.test.ts` |
| 切片 3 (Agent Board) | ① Redis 超时/会话忙时清理保持可重试，不产生 `BLOCKED`；② 模拟进程中断恢复后父会话仍收到且仅收到 1 次 `board-notify:{id}` 通知 | `uv run pytest tests/ -k "agent_board or task_run"` |
| 切片 4 (Runtime/Perf) | ① `Bash` 执行不再发起 `enrich-bash-result` 请求；② `PrepareHistoryStore` 单轮只做 1 次文件哈希且深嵌套 JSON 不崩；③ `Finalizer` 写入轻量指针并在到期后正常生成标题与记忆；④ PG 并发新用户认证不因单锁超时返 503 | `go test ./internal/runner/... ./internal/host/sessions ./internal/server` + `uv run pytest tests/test_internal_runner.py` + `bash scripts/update_python_routes_export.sh --check` |
| 切片 5 (Tools/CLI) | ① `mkdir "2026 Q4 报表"` 放行、`cat << 'EOF'` 含 `&` 放行、`qwen3.5` `Write` 新建带空格文件不改名；② `SKILL.md` 带 `id["文本 (说明)"]` 保存通过；③ `blade db audit` 对匿名读写仍 `block`、对登录用户规则 `warn` 放行；编译 `blade-cli` | `go test ./internal/runner/tools/...` + `cd builtin/clis/blade-cli && go test ./...` |
| 切片 6 (Web/SDK) | ① 普通/手动压缩中断或丢终态重连后由持久记录收敛，流式与历史一致；② 首页 `HomeInput` 无可用模型时禁用发送，建会话一步带入插件；③ `pnpm build` 核验首屏入口 chunk 不含演示卡片与 `DeveloperMessageList`；④ 全仓 `pnpm typecheck`、`gen:types:check`、`api:check` 通过 | `cd web && pnpm typecheck && pnpm api:check && pnpm --filter @blade-hq/agent-client test && pnpm --filter @blade-hq/agent-react test && pnpm --filter web test && pnpm --filter web build` |


---

## 5. 阶段一代码审查决议（锁定实施边界，不再发散）

结合代码级交叉审查，对 5 项关键边界作出最终裁定，编码时严格按本节执行：

1. **切片 1（个人模型迁移、代理与路由清理）**：
   - **不做旧表自动迁移**：线上 `personal_models` 实测为 0 行，按仓库“不默认做投机性向前兼容”原则，直接切换至 `RuntimeProviderSpec.encrypted_api_key`，本地曾手工测试过的密钥重填即可，严禁编写双读/迁移状态机。
   - **代理能力本期必须交付，不得延后（I-SSRF 保证范围见第 1 节）**：同时支持进程环境变量代理与 Provider 级可选 `proxy_url`。`base_url` 与显式 `proxy_url` 均通过 `PrivateModelHost` 或 Python 等价校验；`dialPersonalModel` 及 Python 拨号守卫约束直连和用户显式代理。运维环境代理使用单独传输，Python 仅读取进程环境变量。代理后的解析和转发由代理自身负责。
   - **重定向最小化**：仅放行**同源（同 scheme/host/port 或同 host 的 http→https 升级，最多 5 跳，且经 `dialPersonalModel` 校验）**重定向，**跨源重定向一律拒绝（`http.ErrUseLastResponse`）**，防止 `Authorization` 或自定义 `x-api-key` 请求头随跨源跳转泄露。
   - **免密标记与全链路路由清理**：免密个人模型继续保留内部来源标识 `model_auth_mode = "personal_key"` 以复用个人传输与平台头隔离，仅在 `api_key != ""` 时附加 `Authorization: Bearer`，且确保明文密钥不落盘进运行历史或公开响应。删除 Go `personalmodels` 时同步清理 `ba/internal/server/server.go`（`:245, :957, :1353`）、`docker/runtime/blade-agent-go-routes.conf:393`、`PersonalModelsPanel.tsx:627`、`go_schema.py` 并更新 `python_routes.json`（`GET /api/version` 原样不动）。

2. **切片 2（Connector / PA 撤权与锁边界）**：
   - **保留 `push.ts` 现有 `currentManagedAuthorization` 核验**：因其同时承担撤权感知、飞书转发授权与本人判定，不引入本地缓存撤权同步新机制。
   - **`connector_lock.go`**：确认无共享本地状态的托管/HTTP 连接器直接绕开事务锁；有共享本地状态的连接器统一走该文件已有的 workspace 文件锁分支（`tryConnectorLock`），彻底移除占用 `max-1` 条 PostgreSQL 连接的 `pg_try_advisory_xact_lock` 分支。
   - **`connector-cards.ts`**：删除 `scopes` 字符串全等与 `finish` 后字符串比对 409，保留同连接、同授权身份与已启用校验。
   - **`memory.ts` 与 `questions.ts`**：`memory.ts` 移除 `JOIN messages`，保留主会话与 revision 校验并对齐 `#4646` 的本人根来源判定，停止追加 `user_memory.sources`；`questions.ts` 保留 `requestId` 与原问题优先归属，同 `execution_id` 多条输入回退时按持久记录消费顺序（确定性排序）取最后一条已消费输入，禁止依赖无序查询。

3. **切片 3（看板清理归属与幂等通知）**：
   - **区分“运行中/抖动”与“确已换主”**：`executor_still_running()` 为真（含 Redis 超时）时返回 `False` 保持 `PENDING` 待下次重试；`session_moved_on(run)` 确认已有后继新 run 接管会话时，跳过对旧 run 的破坏性 worktree 清理并将旧 run 清理标记为 `DONE` 收尾（存量 `blocked` 行重扫时同样先过 `still_owned` + `executor_still_running` + `session_moved_on` 判定，绝不误删后继 worktree）。
   - **父会话通知持久入队**：保留 `_agent_board_notify.py:157-174` 的父会话与项目成员校验；统一以固定 `client_request_id = f"board-notify:{run.id}"` 走持久入队并在目标空闲时唤醒执行（若 `chatqueue` 命中同 `client_request_id` 已存在，核对该已受理请求即视为已送达，避免动态摘要差异报错；非重复的真实入队异常不再吞掉，留给恢复重试），删除 `origin_notify_started` 双阶段标记。

4. **切片 4（Finalizer 冻结分支重建与内容校验）**：
   - **`Finalizer` 指针重建**：指针记录 `(v:2, task, run_id, branch_tip, run_end_log_seq, last_user_ts)`；处理时必须按冻结的 `(branch_tip, run_end_log_seq)` 重建该 run 结束时的精确前缀并经既有 `MaterializeRootEntriesAt` 物化（不读处理时刻的活跃分支尾）；若分支已切换、历史被裁剪或对应 `run_spec` 缺失，按既有 `!source.branchCurrent` 口径安全跳过收尾；兼容消费升级前残留的旧数组 payload 行。
   - **`run_spec_fields.go` 与 `auth_setup.py`**：`run_spec_fields.go` 保留既有内容校验，仅删除命中已存在 CAS 文件时的重复目录 `fsync`；`auth_setup.py` 先将 `/me` 同步 SQL 迁入现有 `provision_user` 线程边界、合并重复吊销查询，并在 PG 模式下以按 `sub` 的 `singleflight` 替代跨用户全局 `_provision_lock`。

5. **切片 5 & 切片 6（工具门禁与 SDK 公开契约）**：
   - **`input_contract.go`**：`unquotedBackground` 补齐跳过 Heredoc 正文（保留顶层后台 `&` 提示引导智能体用 `BgBash`），删除 `mkdirPathWithSpace` 及其后不再使用的字段接线，`qwen3.5` 空格修复仅保留在只读/既有文件工具上。
   - **SDK 公开契约保留**：保留公开的 `getSharedSession`、`getSessionTurns`、`/api/share/{token}` raw 响应（含 Go 侧图片 URL 重写）以及 `shared/projection/history.ts` 不破坏外部 SDK 调用方；仅将内部 `use-task-dialog.ts` 与 `AddContextDialog` 迁移到分页 `/turns`。
   - **压缩持久化顺序**：同一提交内先为普通自动压缩与手动压缩补齐持久记录及 `record_events.go` / `history_reducer.go` / 旧 raw 事件出口，验证重连丢终态、失败/中断、空闲手动压缩在流式与 REST 下一致后，再删除 `AgentSession` 的临时压缩 `history_busy` 对账与 `ManualCompactionRequest`（保留 `history_busy` 可选公开字段）。
   - **扩展侧栏**：移除 `sendFirstMessage` 双重 `connect/dispose` 与切页滞后 state 误拦；后台轮询仅在确认 `subscribeExtensionStateChanged` 已覆盖断线恢复时移除，否则降频为低开销重连兜底。

## 6. 实施验收记录

验证基线为 `e5181a05c`。切片 1–5 的提交依次为 `b8bd0a5eb`、`4af55d82a`、`9ff38846a`、`da8bf012e` 和 `4bb4c0be0`。以下结果对应切片 6 提交时的工作树。

| 范围 | 实际执行与结果 |
| --- | --- |
| Go 网关、runner、host | 在 `ba/` 执行 `go vet ./...` 和 `go test -race ./internal/runner/... ./internal/host/... ./internal/server`，均退出 0。补充执行 `go test -race ./internal/runner -run TestStartClaimDecisionTable`，退出 0，覆盖业务 run 已结束、自动压缩仍在流式状态时的接管收尾。 |
| Python 路由与回归 | `bash scripts/update_python_routes_export.sh` 和同命令加 `--check` 均退出 0。`uv run pytest -q -n 4 --dist loadfile --timeout=30 tests/test_personal_models.py tests/test_user_model_config.py tests/test_runtime_model_config.py tests/test_internal_runner.py tests/test_default_plugins.py tests/test_auth_credentials.py tests/test_agent_board_*.py` 退出 0，564 项通过。此前扩展定向回归 710 项通过、5 项跳过。 |
| Python lint | `uv run ruff check` 退出 1，18 项均在基线以来未变更的 `builtin/skills/资源调度入口` 脚本。`git diff --name-only --diff-filter=ACM e5181a05c -- '*.py' \| xargs uv run ruff check` 退出 0。 |
| CLI | 在 `builtin/clis/blade-cli/` 执行 `go test ./...`，Linux Docker 退出 0，并完成 CLI 编译。macOS 全量命令退出 1，涉及 Linux 进程和 socket 测试。 |
| PA | 在 `web/` 执行 `pnpm --filter personal-agent exec tsc --noEmit`，在 `apps/personal-agent/` 执行 `node_modules/.bin/tsx --test tests/*.test.ts`，均退出 0，605 项测试通过。对本地 PostgreSQL 执行 actiongate 竞态检查及首次登录并发检查，通过。 |
| Web 和 SDK | 在 `web/` 执行 `pnpm typecheck`、`pnpm api:check`、`pnpm --filter @blade-hq/agent-client gen:types:check`、`pnpm --filter @blade-hq/agent-client test --maxWorkers=2`、`pnpm --filter @blade-hq/agent-react test --maxWorkers=2`、`pnpm --filter web test --maxWorkers=2` 和 `pnpm --filter web build`，均退出 0。SDK 714 项通过、3 项跳过，React 1,025 项通过、21 项跳过，Web 1,239 项通过。 |
| 首屏 | 对生产 `index.html` 的入口与 `modulepreload` 递归遍历静态 JS 导入，共 107 个 chunk。25 个卡片模块及 `DeveloperMessageList` 不在静态依赖中，`LatencyWaterfall` 随轨迹组件加载。以 Chromium 新上下文冷启动未登录入口，107 个 JS 请求中未请求这些模块。 |

首页使用既有插件配置路由的 `_account` 会话段保存个人配置，覆盖个人密钥写入和全局配置拒绝。Go 个人模型传输按第 5 节放行限定范围的重定向，Python 模型探测及备用请求路径仍禁用自动重定向。完整 PA 真实存储、runner 与持久时间线链路、登录后轨迹切换及跨机部署路径尚未实测。

### 阶段三收口

合入 `origin/main` 的 `c41b67194`（#4646）后，BA 网页续聊读取 PA 工作台动态上下文，写记忆需证明当前执行为本人来源。已有真实链路用例覆盖输入实际消费、原生问题与恢复、工具路由、持久发布及来源归属（I1–I5）。环境代理采用第 1 节的运维信任边界。公开 `/api/auth/me` 沿用应用的 `asyncio.to_thread(resolve_admin, ...)`，删去被该路由覆盖的 SDK 同步序列化器，PG 用户初始化的等待有 500 ms 上限。`frozen_fields.py` 继续供 Python 会话导出辅助函数读取冻结字段，会话导出和历史投影测试均通过。

| 范围 | 阶段三验证 |
| --- | --- |
| Quick-checks | `git diff --check origin/main HEAD`、`uv run ruff check conftest.py core/src/ host/src/ server/src/ tests/ scripts/build_serif_subset.py scripts/check_test_shards.py scripts/compact_test_durations.py scripts/export_python_routes.py`、`bash scripts/update_python_routes_export.sh --check`、`python3 scripts/check_required_revision.py` 均退出 0。Web 的 `pnpm lint`、`pnpm typecheck`、`pnpm api:check`、`pnpm --filter @blade-hq/agent-client gen:types:check` 均退出 0。 |
| Go | 在 `ba/` 执行 `go test -race ./internal/runner/llm ./internal/runner/tools ./internal/host/actiongate ./internal/apprpc ./internal/socketiogateway ./internal/server`，退出 0。 |
| Python | `uv run pytest -q -n 4 --dist loadfile --timeout=30 tests/test_auth_credentials.py tests/test_auth_provision.py tests/test_personal_models.py tests/test_user_model_config.py tests/test_runtime_model_config.py tests/test_default_plugins.py tests/test_create_session_solution.py tests/test_agent_board_task_runs.py tests/test_session_export.py tests/test_prepare_history_projection.py`，354 项通过，退出 0。 |
| PA | 在 `apps/personal-agent/` 执行 `node_modules/.bin/tsx --test tests/*.test.ts`，606 项通过，退出 0。`uv run pytest -q -n 0 --run-process --timeout=180 tests/test_pa_wait_real_path.py::test_pa_session_continuity_real_path tests/test_pa_wait_real_path.py::test_pa_environment_batch_real_path`，2 项通过，退出 0。 |
| Web 和 SDK | 在 `web/` 分别执行 `pnpm --filter @blade-hq/agent-client test --maxWorkers=2`、`pnpm --filter @blade-hq/agent-react test --maxWorkers=2`、`pnpm --filter web test --maxWorkers=2` 和 `pnpm --filter web build`，均退出 0。SDK 716 项通过、3 项跳过，React 1,025 项通过、21 项跳过，Web 1,241 项通过。 |

阶段三的真实链路使用本地持久存储和测试模型，未复测部署环境 PostgreSQL、跨机部署和登录后轨迹切换。
