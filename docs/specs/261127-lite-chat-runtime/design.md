# 超轻会话运行时（lite chat）

状态：已实现，待端到端验收。本文件记录决策与实现边界；验收结果见文末。

## 问题

现在的执行链路对每一项对话都绑定一个 BSS 沙盒容器，即使这次对话只需要聊天、读文件、用工具、查知识。沙盒是为「跑代码、起服务、装依赖」设计的，代价是容器调度、镜像拉取、端口与网络准备。用户里绝大多数不做这类事，却承担了同样的启动与资源开销。

目标是在不改变现有沙盒模式的前提下，新增一种只做文件读写、不执行代码的运行时，并且单实例足够轻、进程内状态足够少，后续能横向扩容。

## 已确定的边界

1. **只读文件、不执行代码。** 没有 shell、没有后台进程、没有端口。
2. **文件读写走独立 Go 文件服务 + NFS**，用户根目录即 `userhome`（`ba/internal/userhome/resolver.go`）。每个用户一个根。
3. **复用 Go runner 与 Redis**：队列、租约、持锁历史写入、压缩机制全部沿用。
4. **会话与现有模式共用一张表**，用新列 `runtime_kind` 区分，不复用 `solution_id`（它有正式的 Solution 语义）。
5. **暂不做用户 label**，先按路径 `/lite-chat` 分叉；label 后续再加。
6. **不复用 `prepare_run`**：轻量模式自己组装 spec，Python 只保留两个窄接口。
7. **复用 ContextProjector**，不自己拼 `SystemPrompt`。轻量模式砍掉的是 Context service 集合，不是投影机制。

## 目标架构

```mermaid
graph LR
    Browser["浏览器 /lite-chat"] -->|WS + REST| Gateway["Go 接入层<br/>（无状态）"]
    Gateway --> Redis[("Redis<br/>队列 / 租约 / 事件流")]
    Redis --> Lite["ba lite 进程<br/>（执行循环）"]
    Lite -->|一次 DB 读| DB[("SQLite / PostgreSQL<br/>sessions 表")]
    Lite -->|窄接口 1：model profile| Py["Python worker"]
    Lite -->|窄接口 2：context atoms| Py
    Lite -->|读写文件| FS["Go 文件服务"]
    FS --> NFS[("NFS<br/>每用户一个根")]

    Redis --> Runner["ba runner（现有）"]
    Runner -->|gRPC| BSS["BSS 沙盒"]
```

轻量模式与现有模式**只在 `Environment` 实现处分叉**，其余（接入、队列、事件、历史、压缩）共用。

## 关键决策

### D1｜新增进程 `ba lite`，不给现有进程加开关

`ba serve` 里与轻量模式无关的代码量远大于相关部分：路由声明与 nginx 生成、`is_primary_worker` 分支、插件 dispatcher、BSS 路由、端口代理、文件传输中转。加模式开关意味着这些代码永远留在进程里，且每个改动都要判断一次模式。

新增 cmd 让它们在编译期不存在。代价是工具裁剪规则与 prompt 常量会有两份；这个代价可以接受，因为轻量模式那份是**固定的**，不跟随主链路演进。必须共享的部分（`runner/consumer`、`runner/loop/run_step.go`、`host/sessions` 的 history 锁）**通过包复用，不复制**。

### D2｜`Environment` 新增第二个实现

`ba/internal/runner/execution/environment.go:39` 的接口有 9 个方法，实现只有 `sandboxServiceEnvironment`（`bss.go`）。轻量实现：

| 方法 | 行为 |
|---|---|
| `ReadFile` / `WriteFile` / `List` / `Stat` | 调用文件服务 |
| `ReadWorkspaceFile` / `WriteWorkspaceFile` | 同上（轻量模式 workspace 就是用户根） |
| `ReadText` | 客户端侧分页，底层一次 `ReadFile` |
| `ReadFileStream` | 不支持，明确返回错误（避免大量小文件放大 NFS 往返） |
| `Execute` | 返回结构化「当前环境不支持执行命令」 |
| `EnsureRunning` | 空操作 |
| `Close` | 空操作 |

`execution.Open`（`open.go:19`）目前硬性要求 `SandboxServiceSpec != nil`。改为：spec 带 `SandboxServiceSpec` 走 BSS，否则走 lite。**这是唯一的构造点**，其他调用方（`tools/dispatch.go:57`）不需要改。

### D3｜Python 只保留两个窄接口

`prepare_run`（`server/src/blade_agent/server/routes/internal_runner.py:1363`）在一次调用里跑 7 个 phase，且整体包在 `asyncio.to_thread` 里，每次用户输入占一个线程池 slot 直到全部 phase 完成。轻量模式不复用它。

新增两个端点，都**只做本地查询**，不碰 history、不碰 prompt 组装、不碰 Solution：

**`POST /internal/lite/profile`**
输入 `{user_id, model}`，输出 `LLMProfile`。内部就是一次 `resolve_user_model_profile`（`server/src/blade_agent/server/model_request.py:11`）。

这一步不能搬到 Go，理由：
- `_resolve_platform_profile`（`model_request.py:26`）会走 `get_model_catalog_service().get(refresh_provider_ids=...)`，是带缓存的网络探测；
- `_apply_model_auth`（`:70`）需要 `_api_key_store.first_active_v3_plaintext` 解析明文密钥，Go 侧再实现一份就是两条密钥读取路径；
- `model: auto` 的默认选择与 catalog 结果耦合。

调用方按 `(user_id, model)` 在 Redis 缓存（TTL 5 分钟），命中即不调 Python。

**`POST /internal/lite/context`**
输入 `{session_id, user_id, message, branch_tip, start_reason, environment_keys}`，输出 ContextProjector 产出的 atoms 序列（结构同 `_serialize_atom`，`internal_runner.py:722`）。

内部是 `_assemble_context`（`:743`）的裁剪版，**只构造 4 个 service**：

| 保留 | 去掉 |
|---|---|
| `user_profile` | `sandbox_agents_md` |
| `agent_customization` | `group_instruction` |
| `memory_recall` | `topic_assets` / `topic_asset_references` |
| 知识库检索 | `channel_context` |
| | `skill_refs`（轻量模式不做 Skill 路由） |

保留 ContextProjector 的原因是它负责增量表达与去重（`form="diff"`、无变化不注入），绕过它不会报错，但会破坏两条硬约束：`SystemPrompt` 在单次 run 内固定，以及动态变化只走 ContextProjector。

### D4｜文件服务独立进程，错误分类不可互降

新增 `ba/cmd/filestore`，NFS 后端，按 `(user_id, logical_path)` 寻址，不对外暴露 NFS 挂载点或导出路径。

协议错误必须三类分明：

| 分类 | 含义 | 模型可见 |
|---|---|---|
| `not_found` | 文件确实不存在 | 是 |
| `unavailable` | 超时、NFS stale、服务不可达 | 是，且**不得呈现为事实** |
| `forbidden` | 越权或路径逃逸 | 是 |

把 `unavailable` 降级成 `not_found` 会让模型认为文件不存在并覆盖它，属于静默数据损坏，因此分类在协议层固定，客户端不得合并。

路径解析复用 `userhome.Resolver` 的「subject → 数值 ID → `<root>/<id>`」映射，`parseID`（`resolver.go`）已经强制 id 为数字，防止 `../other-user` 逃逸。能力型 subject（`sessioncap.SessionID != ""`）在 `resolver.go:145` 刻意不走 FilesRoot，轻量模式沿用该行为。

### D5｜会话表新增 `runtime_kind`

`sessions` 表加列 `runtime_kind`，取值 `sandbox`（默认）/ `lite`。存量行不需要回填，默认值即正确语义。

需要同步修改的位置：

- 新增 Alembic 迁移（`server/alembic/versions/`）
- `ba/internal/host/sessions/reader.go:69` 的 `sessionColumns`
- `ba/internal/host/sessions/models.go:10` 的 `Session`
- `host/src/blade_agent/host/sessions/_index_models.py:23` 的 `SessionInfo`
- `host/src/blade_agent/host/sessions/index.py` 的会话创建路径

轻量会话出现在用户的正常会话列表中，带标识，不另做列表。

### D6｜多实例不兼容的部分在编写时就删掉

按「减少进程内状态」的目标，轻量模式**不做**以下内容：

1. 插件 registry 同步（`prepare_run` 的 `registry_token_plugin_sync` phase）
2. `serverapi/workers.go` 的 `affinity()` 与 worker 0 固定
3. `is_primary_worker()` 承担的单例任务（调度、清理、索引重建）
4. 进程内文件传输中转
5. `prepare_once()` 共享路径准备
6. 挂在连接上的会话运行状态
7. 回放固定在 worker 0

这些是编写约束，不是后续待办。设计依据见 `docs/specs/261126-k8s-horizontal-scaling/design.md` 的 G3/G4/G5。

本设计**不与该文档对齐**，但两者不冲突：本文只保证轻量模式自身不带这些状态，不改变现有模式的扩容方案。

## 一次输入的处理链路

```
ba lite 收到用户输入
  ├─ 1. 读 sessions 表（1 次 DB query，reader.go 已有能力）
  ├─ 2. 取 model profile
  │      └─ Redis 命中则跳过；miss 时 POST /internal/lite/profile
  ├─ 3. 打开 history（复用 host/sessions，带写锁）
  ├─ 4. POST /internal/lite/context  → atoms
  └─ 5. 拼 RunSpec（常量 SystemPrompt 骨架 + atoms + 工具集）
        └─ tools.New → execution.Open → lite Environment
```

热路径（profile 缓存命中）：1 次 DB 读 + 1 次 Python 短调用 + 若干文件服务调用。

## 复用与不复用

| 复用（包级） | 不复用（不写进 lite） |
|---|---|
| `runner/redis.go`、`runner/consumer/` | `tools/code_mode.go`、`code_skill.go`、`bg.go` |
| `runner/loop/run_step.go`、`run_tools.go` | `tools/plugins.go` 的插件分支 |
| `host/sessions` 的 history 锁与写入 | `internal_runner.py` 的 `prepare_run` |
| `socketiogateway`（只保留连接，不挂业务态） | `is_primary_worker` 的调度任务 |
| `runner/compaction/` | 端口代理、文件传输中转 |

工具集：`Read` / `Write` / `Edit` / `Ls` / `Grep` / `AskUserQuestion` / 平台工具。不含 `Bash` / `BgBash` / `code:run` / `RenderHtml`（渲染依赖执行环境）/ Skill 调用。

## 测试策略

- 文件服务：错误分类互不降级；路径逃逸被拒；NFS 超时返回 `unavailable` 而非 `not_found`。
- `lite` Environment：`Execute` 返回结构化错误而非 panic；读写走文件服务；`ReadFileStream` 明确拒绝。
- 窄接口：`/internal/lite/profile` 与 `/internal/lite/context` 不触碰 history 与 prompt 组装（用调用计数断言）。
- spec 组装：`runtime_kind=lite` 时不产生 `SandboxServiceSpec`；工具集与声明一致。
- 历史一致性：轻量会话的流式事件与历史加载产出相同序列（沿用现有 parity 测试形态）。
- 迁移：`runtime_kind` 默认值对存量行为 `sandbox`；`sessionColumns` 与 `Session` 对齐。

## 非目标

- 不做用户 label，不做自动选择模式。
- 不做 `/lite-chat` 与沙盒模式的会话互转。
- 不改执行循环、租约、recovery snapshot、压缩。
- 不改现有沙盒链路。
- 不做横向扩容的部署物（属 `261126-k8s-horizontal-scaling`）。
- 不做轻量模式的插件、MCP、Skill 路由、子智能体。

## 风险

1. **同一用户两条运行路径并行**：轻量会话与沙盒会话可同时写 `userhome`。会话历史有写锁，**文件没有**。轻量模式的写入需要明确接受这一风险，或后续加按 `(user, path)` 的版本戳校验（CAS），本设计暂不做 CAS。
2. **`/lite-chat` 无 label 门槛**：任何用户都能访问，需要在入口做准入限制，避免绕过现有并发阈值。具体阈值见实现阶段。
3. **profile 缓存与密钥轮换**：TTL 过长会用到已轮换的密钥，取 5 分钟级。

## 实现记录

### 落地结构

| 层 | 位置 |
|---|---|
| 文件服务 | `ba/internal/filestore/`（协议、路径解析、存储、HTTP）；默认由 `ba lite` 进程内直接使用，`ba/cmd/filestore/` 仅用于分离部署 |
| 轻量环境 | `ba/internal/runner/execution/lite.go`，由 `execution.Open` 按 spec 分流 |
| 轻量服务端 | `ba/internal/lite/`（spec 组装、profile 缓存）、`ba/cmd/lite/`（独立进程） |
| 窄接口 | `server/src/blade_agent/server/routes/lite_runner.py` |
| 会话创建与投递 | `ba/internal/server/lite_api.go`（纯 Go，不经 Python） |
| 会话字段 | `sessions.runtime_kind`，迁移 `a1c4e7f2b930` |
| 队列分流 | `runner_dispatch.pending_runs_stream` |
| 入口 | `web/apps/web/src/pages/LiteChatPage.tsx`，路由 `/lite-chat` |

### 实现时发现并处理的问题

1. **`RemoveWorkspaceFile` / `ListWorkspaceFiles` 用具体类型断言**（`bss.go`）。这两个自由函数把环境硬绑成 `*sandboxServiceEnvironment`，新增实现会静默失败。改成 `workspaceRemover` / `workspaceLister` 接口断言：没有该方法的实现返回明确错误，而不是什么都不做。
2. **`_assemble_context` 需要裁剪入口**。原本只能构造完整 service 集合。新增可选参数 `drop_services`，把对应 fetcher 置为 `None`——loader 对 `None` 本来就答 `Absent`，因此投影、排序与 diff 行为不变，不需要在每条 loader 里加 lite 分支。
3. **工具黑名单按解析名而非显示名匹配**。注册表工具解析成 `source:Name`，用整串比较会漏掉 `bash:Bash`。改为匹配尾段，但 `code:run` 的尾段 `run` 过于通用，因此另设精确名单，避免误伤同名工具。
4. **`prepare_run_delivery` 返回队列名**。队列在已加载 session 处决定并随返回值传出，避免调用方为选队列再读一次 session 并读到不同结果。
5. **会话创建有两层 `create_session`**（`EngineSessionCreateMixin` 与 `SessionManager`），只给内层加参数会让外层在收到 `runtime_kind` 时抛 `TypeError`。只有传入该参数的请求会失败，沙盒路径完全正常，所以常规测试发现不了；已补齐两层，并加签名断言防止再次漏层。
6. **运行时恢复会丢失环境绑定**。`run_prepare.go` 原本只回填 `SandboxServiceSpec`，漏掉 `FileServiceSpec` 会让恢复的 lite 会话去找一个不存在的容器。已一并回填。

### 验证

- Go：`go test ./...` 全通过，除 `internal/runner` 的 `TestPreviousProtocolSamples`——已确认在改动前即失败（stash 后复现），与本设计无关。
- Python：`tests/test_lite_runner.py`、`tests/test_lite_run_queue.py`、会话索引相关用例通过；`ruff check` 干净。
- 迁移：`alembic heads` 唯一且等于 `RequiredRevision`。
- 前端：`tsc --noEmit` 与 `eslint` 干净。
- 文件服务冒烟：真实进程验证写入、读取、`not_found`/`forbidden`/`401` 分类与目录列表。

### 会话创建改为纯 Go（实现期修正）

初版把 `/api/lite/sessions` 做在 Python。实测发现两个问题：

1. **慢**。`engine.create_session` 会初始化 Solution、暂存沙盒资源、占用端口块、启动 FileWatcher、同步插件 registry——lite 没有容器，这些全是浪费。
2. **投错队列**。投递发生在 Go 网关的 `chat:send` 侧，等 Python 的 `pending_runs_stream()` 介入时，沙盒 runner 已经认领了任务。日志证据：会话创建后紧跟 `/internal/runner/prepare` 和 `/internal/runner/prepare-sandbox`，全程没有一次 `/internal/lite/*`。

改为 Go 直接完成：`ba/internal/server/lite_api.go` 写目录、写 `session_header`（复用 `sessions.OpenWriter`，与 replay 路径同一实现）、写 `sessions` 行、投 `runs:pending:lite`。队列由刚写入的行决定，不存在两处判断不一致的可能。

实现期修掉的两个缺陷：

- **INSERT 列位置错位**：`runtime_kind` 一度被赋成 `'created'`，因为字面量被拼在占位符之后。改为所有列都按位绑定。
- **`AddRunTo` 在未配置队列时 nil panic**：改为返回「run queue is not configured」，让请求得到 503 而不是 500 堆栈。

### 文件后端并入 lite runner（实现期修正）

最初把文件服务设计成独立进程，理由是「NFS 卡顿不能拖垮执行进程」。核查后发现这个理由站不住：`ba serve` 本来就在读写同一个挂载点（`server.go` 的用户文件路径），隔离早就不存在，额外进程只多了一次 HTTP 往返和一个要部署的东西。

改为：`execution.Files` 接口有两个实现——`filestore.Store`（进程内）和 `filestore.Client`（HTTP）。`ba lite` 默认用前者，通过 `execution.LiteFiles` 注入；设置了 `BLADE_FILE_SERVICE_URL` 时回退到后者，保留分离部署的可能。`Store` 同时接过了 CAS 校验，进程内调用和 HTTP 调用走同一份实现。

### 启动方式

`~/workspace/python/start_work.sh` 拉起 `ba-lite`（默认端口 18124，队列 `runs:pending:lite`）。`BA_ENABLE_LITE=0` 可关闭。文件在进程内读写，因此**不要**为它设置 `BLADE_FILE_SERVICE_URL`。

### 尚未验证

- **端到端链路未跑通**：需要 `ba lite` + Python + Redis + 文件服务同时在线，验证 `/lite-chat` 创建会话 → 输入 → runner 消费 → 历史写回。这是交付前必须补的证据。
- 跨机文件服务（NFS 真实后端）未验证，只在本地目录上跑过。

## 与既有记录的关系

- 执行循环归属见 `docs/specs/260929-agent-runtime-split/design.md`。
- 多副本部署方案见 `docs/specs/261126-k8s-horizontal-scaling/design.md`（本设计只采纳其「少进程内状态」的结论，不对齐其部署物）。
- Go 入口路由所有权见 `ba/internal/server/README.md`。
- 知识库语义见 `docs/specs/261029-builtin-knowledge-library/design.md`。
