# 服务水平扩容：无状态接入层 + 单例执行容器

状态：草案（draft）。本文件记录核查结论与改造方案，尚未开始实现。

## 目标架构

```
nginx pod（N 副本，入口）
        ↓  cookie 一致性哈希（性能优化，非正确性要求）
服务 pod（N 副本，复用现有镜像，python + golang 同 pod）
        ↓
Redis（共享状态：会话租约、事件流、socket 路由、任务队列）
        ↓
runner 集群（N 副本，可跨机器，消费者组抢活）       单例任务容器（1 副本，只跑 Python 定时任务）
        ↓  gRPC
BSS 沙盒集群
```

判定标准：一个服务 pod 被 kill 后，用户 socket 重连到任意其它 pod，体验连续；服务 pod 可以随请求量扩缩容；runner 可以跨机器扩容；各部分都能滚动升级。

**两处「单例」需要分开看：**

- **runner 不是单例。** 核查发现 runner 已经是标准的分布式消费者（见「runner 跨机部署」一节），可以像服务 pod 一样水平扩容。本文早期把 runner 和单例任务放在一起是错的，已修正。
- **Python 侧的 `is_primary_worker()` 任务才是单例**，且这个单例**不参与弹性伸缩**，靠快速重启与幂等任务恢复，不靠多副本。

## 问题：现在为什么不能多副本

镜像被设计成「一个容器 = 完整单机栈」。`docker/runtime/entrypoint.sh` 在一个容器里起 nginx、Go `ba serve`（18021）、N 个 uvicorn worker（`internal_port + 2*i`）、迁移进程，且 nginx 上游全部写成 `127.0.0.1`（`docker/runtime/nginx.conf.template:121-147`）。把这个整体复制成多个 pod，会有四处必然出错：

1. **入口地址是回环**。`blade_agent_uvicorn`、`blade_agent_http_workers`、`blade_agent_go` 三个 upstream 都指向 `127.0.0.1`，没有跨机服务发现。
2. **单例进程任务被复制成 N 份**。`is_primary_worker()`（`host/src/blade_agent/host/worker_roles.py`）决定调度、清理、索引重建等任务归属，它的语义是「容器内 worker 0」，不是「集群内唯一」。多 pod 下每个 pod 都有一个 primary。
3. **Pod 内还有进程态运行数据**：管理员探针 run 状态在 worker 进程内存（`ba/internal/runner/serverapi/workers.go:104 affinity()` 的注释）、回放固定在 HTTP worker 0、会话/Daemon 文件传输中转记录与本地中转目录是进程内+pod 本地盘（`ba/internal/server/README.md`）。
4. **共享路径准备假设同一块盘**。`prepare_once()` 的 marker 落在 workspace 上，多个 pod 各自独立盘时退化为每 pod 各准备一遍（可接受），共享 PVC 时变成跨 pod 并发删建同一路径（曾导致容器重启循环）。

## 核查结论

这次核查的是「哪些已经就绪、哪些是真缺口」，结论比预期好：**执行循环和跨实例事件中继已经做好准备，剩下的缺口集中在入口寻址与单例任务归属。**

### 已就绪，不需要新增机制

| 项 | 证据 |
|---|---|
| 执行循环不在接入 pod 内 | `ba/cmd/runner/main.go` 是独立二进制；`ba serve` 与 `ba runner` 是不同进程 |
| 会话归属有 Redis 租约 | `ba/internal/runner/owner.go:208` `Lease{Redis, SessionID, RunnerID, UserID}` + `Acquire` / `keep` / `heartbeat`；`sess:{sid}:lease` 已被 `server/src/blade_agent/server/routes/_agent_board_upgrade.py:82` 读取 |
| 运行中断可恢复 | `owner.go:154` 在取租约前解析唯一 recovery snapshot（`ResolveRunSpec`），`Kind == "recover"` 有独立语义，缺失 blob 时保留可恢复性 |
| 跨实例 socket 事件中继已存在 | `ba/internal/socketiogateway/stream.go` 用 Redis Stream（`blade:socket:out` + `tail`）做 relay，每条 `record` 带 `Instance` 字段，`deliver()` 首行按 `r.Instance != g.instance` 过滤 |
| 事件已有断点语义 | `snapshot` 脚本用 `XRANGE ... (after, +`，`continuous()` 校验 `prev` 链，断链时 `resync()`；`record.After`(`after_log_seq`)、`Resume` 已存在 |
| socket 业务调用已是 HTTP 到 worker | `gateway.go:135 call(ctx, worker, op, ...)` 打 `POST {worker}/api/internal/socket/{op}`，`workers []string` 是可注入列表 |
| 频率/租约类协同已走 Redis | pack hook 额度（多网关共用）、OAuth state、`runner:model-changed` 发布、`sess:{sid}:lease` |

### 真缺口

**G1｜worker 地址来源写死在回环。**
`ba/internal/server/server.go:911`：
```go
socketWorkers := metrics.WorkerMetricsURLs("127.0.0.1", pythonPort, metrics.PythonWorkerCount())[:...]
for i, worker := range socketWorkers {
    socketWorkers[i] = strings.TrimSuffix(worker, "/metrics")
}
```
`socketiogateway.New(..., socketWorkers, ...)` 和 `serverapi.NewPool(socketWorkers, serviceKey)` 都吃这份列表。跨 pod 时它必须来自部署配置（服务 pod 的 headless Service 或显式地址列表），而不是由 `pythonPort` 推导。

**G2｜服务鉴权密钥是容器本地文件。**
`serviceauth.LoadOrCreate(*workspace)`（`ba/cmd/runner/main.go`）与 Python `service_auth._load_or_create_key` 都在 workspace 下落一份。跨 pod 互调要求两侧共享同一密钥，需要改为从部署注入（Secret），保留从 workspace 读取作为单机回退。

**G3｜`is_primary_worker()` 是容器内布尔，不是集群唯一性。**
调用点：`server/src/blade_agent/server/app.py:273,309,348,368,385,619,631`、`runner_lifecycle.py:23,376`、`session_guards.py:138`、`admin_dashboard/rollup.py:50`、`search_index_runtime.py:867`、`payload_cleanup.py:25`、`routes/_project_import_export.py:103`。这些在目标架构里应归 **单例容器**，而不是「Pod 内 worker 0」。

**G4｜回放与管理员探针固定在 worker 0。**
`serverapi/workers.go` 的 `affinity()` 返回 `p.urls[0]`；`PythonHandler` 把 `/internal/runner/session-maintenance` 固定到 `retainedWorker`。多 pod 下 `urls[0]` 是 pod 内地址，语义变成「本 pod worker 0」，跨 pod 的粘性不再成立。探针 run 状态需要外置到 Redis，否则创建与轮询会落到不同 pod。

**G5｜文件传输中转在进程内 + pod 本地盘。**
`ba/internal/server/README.md`：「会话和 Daemon 的文件传输接口共用 Go 进程内记录与本地中转目录」「网关重启后，在途传输需重新发起」。缩容时正在进行的传输会直接丢失。

**G6｜迁移在 entrypoint 内随容器启动。**
多 pod 滚动升级会并发执行 Alembic 迁移。这与 AGENTS.md 中「不区分用户的共享表并发写会死锁」属同一类风险，且生产是 PostgreSQL。

**G7｜nginx 上游与粘性键的粒度变化。**
`nginx.conf.template:133-140` 的 `hash $cookie_blade_token consistent` 目标是 pod 内 worker 端口列表（`${BLADE_AGENT_HTTP_WORKER_UPSTREAMS}`）。拆出独立 nginx pod 后，哈希目标变成服务 pod 地址，k8s Service 不做 cookie 哈希，需要 nginx pod 直连 headless Service 的 pod IP（或改用 Ingress）。因为 G-已就绪项里的跨实例事件中继已经存在，**粘性从此只是缓存局部性优化，不是正确性要求**——这是本架构最大的收益，选型自由度显著变宽。

## 决定

### D1｜服务 pod 保留 pod 内连接表，不把连接表外置

有两种做法：把连接表搬进 Redis（任何 pod 都能给任意连接投递），或保留 pod 内连接表并接受重连。选后者，理由：
- 跨实例事件中继已存在（Stream + `Instance` 过滤 + `resync`），事件一致性由 Redis 保证；
- 连接表外置会引入「每个 emit 跨 pod 转发一跳」的延迟，而收益只是「不必重连」；
- 客户端已有断点续传参数（`record.After`、`Resume`），重连是既有路径。

因此服务 pod 的 Go 网关**保持有状态**，但状态只影响「这条连接在哪个 pod」，不影响用户可见的数据连续性。

### D2｜单例任务搬进单例容器，不做分布式选主

已有单例容器，就不在服务 pod 里做 leader election。把 G3 列出的任务改由单例容器执行。这比租约方案省掉一整块工作，也让「谁跑定时任务」在运维上直接可见。

**这个单例容器只承载 Python 定时任务，不承载 runner 执行。** runner 走独立的、可多副本的 Deployment（见下一节）。

代价：单例容器重启期间这些任务停止。因此这些任务必须幂等、可重入，且滚动升级时先起新的再停旧的。核查显示至少部分已具备该性质（`owner.go` 的 recovery snapshot、`reconcile_board_once` 的 `sess:{sid}:lease` 校验），但需逐项确认。

### D3｜入口改为独立 nginx pod + headless Service

nginx pod 与业务 pod 分离，`upstream` 指向 headless Service 的 pod 地址集合，保留 `hash $cookie_blade_token consistent` 作为性能优化。放弃依赖 k8s Service 层做粘性。

### D4｜迁移拆为独立 Job

entrypoint 不再执行迁移。`replicas` 与 `RollingUpdate` 才有意义。单机部署保留现有行为作为默认（迁移随启动），仅在多副本部署配置下切换——这里需要确认是否保留这两种模式的兼容，见「待确认」。

### D5｜角色开关复用同一镜像

`entrypoint.sh` 增加角色开关，同一镜像按角色启动不同进程集合：
- `service`：Go `ba serve` + N 个 uvicorn worker
- `nginx`：仅 nginx
- `singleton`：`ba runner`
- `all`：现有单机行为（默认，不变）

「复用镜像」的可行性由 `ba serve` / `ba runner` 已是独立二进制支撑，不需要拆镜像。

## runner 跨机部署

这一节回答「runner 能不能也扩机器」。结论是**能，机制已经全部具备，Redis 就是总控，不需要新写控制面**。

### 已具备的分布式机制

| 能力 | 证据 |
|---|---|
| 任务是 Redis 消费者组，天然多消费者分摊 | `ba/internal/runner/redis.go:241` `XReadGroup{Group: "runners", Consumer: runnerID, Streams: ["runs:pending", ">"]}`；同一条消息只投给一个 consumer |
| 会话全局独占 | `redis.go:445` 的 `acquireLease` Lua：`GET` 比对持有者，不同则返回 `ErrLeaseHeld`；`leaseTTL = 30s`，`keep()` 每 10s 续约（`redis.go:555`） |
| 单用户并发上限 | 同一脚本的 `userLeaseKey` + `ZCARD >= limit` 校验 |
| 死机器自动接管 | `owner.go:62` `PruneDeadLease`、`redis.go:281` `XClaim`（`MinIdle` 超时转投活 consumer）、`owner.go` 的 `Kind == "recover"` 分支 |
| 历史写入跨机串行 | `owner.go:28` 注释「StartClaim locks the history before claiming the Redis lease」 |
| 事件跨机广播 | `redis.go:410` `BatchPublisher`：`XADD eventKey(sid)` + `Publish("runner:events", sid)` |

因此「总控」的职责已被现有组件分摊：任务分发=Redis Stream 消费者组、会话独占=Redis 租约、死节点接管=`XClaim`+`PruneDeadLease`+`recover`、并发限流=租约脚本。再加一个「总控服务」只会变成单点。

### 缺口

**R1｜跨机共享 workspace（部署前置，未满足）**

`--workspace` 是「shared workspace path」，`StartClaim` 用 `HistoryWrites{Workspace: workspace}` 直接读写磁盘会话文件。当前 218 上的部署（`/data/box-deploy/agent/blade-runner/docker-compose.yaml`）是把 `/opt/box-deploy/workspace` 以 bind mount 挂进容器，**本地 ext4，未跨机共享**。只有 1 个 runner 时可行，加到第二台机器就读不到别人写的会话目录。

**注意 workspace 与用户目录不是一回事，两者都要共享：**

| 路径 | 内容 | 现状 |
|---|---|---|
| `/opt/box/files/users` | 用户在沙盒里看到的文件（`文档`/`图片`/`项目`/`智能助手工作空间`），按 user_id 分目录 | **已 NFS 共享**：218 导出，249 挂 `/mnt/blade-os-users`（`vers=4.2`），另有 248 |
| `/opt/box-deploy/workspace` | 会话历史 + 会话工作目录，按 session_id 分目录（2676 条，4.5G） | **本地 ext4，未共享** |

用户文件共享解决的是「用户能看到自己的文件」；runner 接管需要的是「runner B 能读到 runner A 写的会话历史」。两者不能互相替代。

**R1 处置**：NFS 服务端在 218 已就绪（`nfs-server` + `nfs-kernel-server` active，exports 实际在 `/etc/exports.d/blade-bss-249.exports`，`/etc/exports` 本身为空），把 `/opt/box-deploy/workspace` 加进 exports 即可。**必须用 NFSv4**（不能用 v3 依赖 NLM），现有挂载已是 `vers=4.2`。

**R2｜服务密钥每机各生成一份（G2）**

`serviceauth.LoadOrCreate(*workspace)` 落在 workspace 下，各机独立生成会导致互调不通。改为 Secret 注入，workspace 读取保留为单机回退。

**R3｜网关地址写死回环（G1）**

`--plugin-gateway-url` 默认 `http://127.0.0.1:18021`；同时 `ba/internal/server/server.go:911` 的 `socketWorkers` 也要能解析到多机 runner。与 G1 同一处改动。

**R4｜部署物落后于代码**

现有 compose 仍传 `--server-url http://127.0.0.1:18020`，而 `ba/cmd/runner/main.go` 已把它标为 `deprecated; Python workers are resolved by the Go internal gateway`。迁移时一并清理。

### 降低跨机锁依赖

正常执行路径上，`StartClaim` 的「先锁历史再取租约」加上租约全局独占，已经保证**同一会话同一时刻只有一个 runner 在写**，热路径不依赖文件锁。真正会跨目录访问的是维护路径：

- `ba/internal/server/runner_lifecycle.go:62` `RunnerMaintenance.DrainIdle`：遍历多个 session id，注释写明「a busy session is left to its owner」；
- `runner_rewind.go:36`、`runner_history_handlers.go:292`：对自身不拥有的会话发起 history 写入；
- 会话接管（recover）与 `PruneDeadLease`：故障时的清扫。

文件锁实现在 `ba/internal/host/sessions/writer_lock_unix.go`（`unix.Flock(LOCK_EX|LOCK_NB)`），冲突时返回 `ErrHistoryBusy`，由 `history_writes.go:50` 降级为 Redis 命令队列——**不会静默丢数据**，最坏是延迟。

**决定**：`DrainIdle` 等维护扫描改为**先查 Redis 租约再碰文件**：

```
for sid in 待清扫会话:
    if Redis.GET(sess:{sid}:lease) 存在:   # 有 owner 在跑
        continue                            # 直接跳过，不碰文件
    尝试 Open(sid) → 处理                    # 只剩单机内并发，flock 足够
```

这样跨机正确性从「NFS 的 flock 语义」转移到「已在生产验证的 Redis 租约」，NFS 只承担它的强项（文件共享可读），不承担弱项（跨机锁）。代价是一次 Redis 查询。

### 待实测

**R5｜NFS 上的 fsync 代价**

`ba/internal/host/sessions/writer.go` 的 `f.Sync()` 出现在 L111、L351、L480，历史写入每条记录都走。本地 ext4 是毫秒级，NFS 是网络往返级。这不是正确性问题，但会拖慢执行循环。

**验证方法**：对比本地盘 workspace 与 NFS workspace 下 runner 的写入吞吐与端到端响应；若差异明显，评估是否被 LLM 调用时延掩盖。

**R6｜NFSv4 flock 跨客户端互斥**

即使做了上面的 Redis 前置判断，仍需确认降级路径成立。用两台机器实测：

```bash
# 机器 A
flock -n /mnt/workspace-test/lockfile -c 'sleep 5' &
# 机器 B（A 持有期间执行，期望失败）
flock -n /mnt/workspace-test/lockfile -c 'echo got-lock'; echo "exit=$?"
```

再用真实场景补一次：两台机器各起一个 runner，制造同一会话的并发 claim，确认只有一个拿到租约、另一个走 `ErrHistoryBusy`→Redis 队列。

### 部署形态

```yaml
# runner：可多副本，可跨机器
kind: Deployment
spec:
  replicas: N
  # readinessProbe 直接用已有端点，不用新增代码
  #   GET :18122/ready  → 200 表示未 draining 且 Redis 可达
  #   GET :18122/live   → 存活

# 单例任务：只跑 Python 定时任务
kind: Deployment
spec:
  replicas: 1
  strategy:
    type: Recreate   # 先停后起，避免短暂存在两个实例重复执行
```

`ba/cmd/runner/main.go` 已有 `/live`、`/ready` 端点（`/ready` 检查 `draining` 与 Redis `Ping`），k8s 探针可直接复用。但现有 compose 里的 `stop_grace_period: 24h0m0s` 不能直接搬进 k8s，需要确认 runner 收到 SIGTERM 后的排空行为（见待确认 5）。

## 改造顺序

依赖关系决定顺序，前一步不做后一步无意义。括号内是对应的 GitHub 子 issue（父项 #4791）：

1. **G3 → 单例容器**：把 `is_primary_worker()` 的任务归属改成角色判断。最独立，先做；不先做则扩容只会放大 bug。（#4792，A 组）
2. **G2 + G1**：服务鉴权密钥改注入；worker 地址列表改配置来源。这是拆 pod 的前置。（#4793，B 组）
3. **D5**：entrypoint 角色开关，`all` 保持默认，先做到「同一镜像可单机跑，也可分角色跑」。（#4793）
4. **G6**：迁移拆 Job。（#4793）
5. **D3**：nginx 独立 pod + headless Service。（#4793）
6. **G4**：探针 run 状态外置 Redis，去掉 `affinity()` 的跨 pod 语义依赖。（#4795，D 组）
7. **G5**：文件传输中转改共享存储。（#4795）
8. **R1 + R2 + R3**：workspace 上 NFS、密钥注入、runner 地址寻址。runner 要想跨机，这一步是前置。（#4794，C 组）
9. **维护路径改 Redis 前置判断**：`DrainIdle` 等不再依赖跨机 flock。（#4794）
10. **压测与验证**：乱序 kill pod、滚动升级期间重连、缩容中断流；以及 R5/R6 的 NFS 实测。（父项 #4791 整体验收）

## 影响面

- `docker/runtime/entrypoint.sh`、`docker/runtime/nginx.conf.template`：角色开关与上游寻址。
- `ba/internal/server/server.go:911` 起的 worker 列表构造、`socketiogateway.New`、`serverapi.NewPool`。
- `ba/cmd/runner/main.go` 的 `--plugin-gateway-url` / `--workspace` / 服务密钥加载，以及已废弃的 `--server-url`。
- `ba/internal/server/runner_lifecycle.go` 的 `DrainIdle`：改为先查 `sess:{sid}:lease` 再碰文件。
- 部署物：`/data/box-deploy/agent/blade-runner/docker-compose.yaml` 的 volumes、environment、healthcheck、stop_grace_period；NFS exports。
- `ba/internal/runner/serverapi/workers.go` 的 `affinity()` 与 `PythonHandler` 的 worker 0 固定。
- Python `worker_roles.py` 及上文列出的全部 `is_primary_worker()` 调用点。
- 部署物：迁移 Job、Secret（服务密钥）、headless Service。

## 不做

- 不改执行循环本身。runner 的租约、recovery snapshot、compaction 机制不动。
- 不把连接表搬进 Redis（D1）。
- 不给单例容器做多副本或选主（D2）。runner 可以多副本，但那是消费者组天然分摊，不需要选主。
- 不新写 runner「总控」服务：Redis 消费者组 + 租约已经承担这个职责，额外控制面只会引入单点。
- 不改沙盒链路：仍由 runner 经 gRPC 调 BSS。
- 不引入 k8s Operator / CRD，部署物用标准 Deployment + Service + Job。
- 不改变单机（非 k8s）部署的默认行为。

## 待确认

1. **迁移是否保留「随启动执行」的单机模式？**（D4）保留则需两套路径；不保留则单机部署也要手动跑迁移。倾向保留，用配置切换，但需要明确单一开关语义，避免又变成两套实现。
2. **单例容器的可用性要求是什么？** 若要求「重启期间任务不中断」，G3 的任务需要逐项确认幂等性，可能需要补充「上次未完成向下次交接」的机制；若接受短暂停止，只需确认幂等。
3. **服务 pod 的 Go 网关是否需要在缩容时优雅接管？** 现状是重连（D1）。若产品要求缩容期间「流不断」，则需回到 D1 的另一个选项，成本显著上升。
4. **workspace 用共享 NFS 还是每 pod 独立盘？** 服务 pod 的 `prepare_once()` 独立盘可接受（退化为各 pod 各自准备）；但 **runner 跨机时共享是硬需求**（R1），不能用独立盘。k3s 默认 `local-path` 是 node 本地盘，不满足 R1，需要额外挂 NFS 或装网络存储。
5. **runner 的优雅退出行为是什么？** 现有 compose 设了 `stop_grace_period: 24h0m0s`，暗示 runner 会长期持有会话。k8s 里不能这么设，需要确认：收到 SIGTERM 后是立即释放租约并让别的 runner 接管（快，但会中断执行），还是排空当前 run（慢，可能超过 `terminationGracePeriodSeconds`）。这决定 runner Deployment 的 `terminationGracePeriodSeconds` 和缩容策略。
6. **NFS 上的 fsync 延迟是否可接受？**（R5）需要实测数据才能定，不能凭推理。

## 验证

草案阶段只列出必须覆盖的验收结果，具体用例在实现时补：

- 服务 pod 数量从 N 变 N+1 时，进行中的会话 socket 可重连，事件无缺失（`after_log_seq` 连续）。
- 任意服务 pod 被 kill，客户端在重连后能继续收到该会话事件，且不出现重复事件。
- 服务 pod 缩容时被选中的连接断开，重连后不丢事件。
- 单例容器滚动升级后，G3 列出的任务各只运行一份（跨 pod 不可重复）。
- 多副本滚动升级期间迁移只执行一次，且不出现 PG 死锁。
- 跨 pod 的 `/api/internal/runner/*` 调用成功（验证 G2 密钥与 G1 寻址）。
- 单机部署（`BLADE_ROLE=all`）行为与现状一致。
- runner 集群：两台机器各起一个 runner，kill 其中一个正在跑会话的进程，另一个能在 `leaseTTL` 内接管（`recover`），会话历史连续无丢失。
- runner 集群：同一会话并发 claim 时只有一个成功，另一个走 `ErrHistoryBusy` 降级而不报错。
- NFS 上 `flock` 跨客户端互斥成立（R6 脚本 + 并发 claim 场景）。
- NFS workspace 下的写入吞吐与本地盘对比数据（R5）。

## 与既有记录的关系

- 追踪父项：[#4791](https://github.com/blade-hq/blade-agent/issues/4791)；子项 #4792 / #4793 / #4794 / #4795。
- 执行循环归属与拆分见 `docs/specs/260929-agent-runtime-split/design.md`。
- Go 入口路由所有权与保留边界见 `ba/internal/server/README.md`；本文 D3 改变的是上游寻址，不改变路由所有权表。
- BSS 沙盒调度不在本文范围内，仍由 runner 经 gRPC 驱动。
