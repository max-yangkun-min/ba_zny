# R13：定时任务恢复与 SQLite 分配所有权

关联：#3253，BIG #3240。基于 exact-main 合成基线 d4aef8ab8736d9c2d202da146564f17407fdbe58。

## 已复现的问题

在 cloud 临时数据库中，以 spawn 创建真实进程，每个进程独立连接 SQLite；用 Barrier 同步竞争窗口，不使用长 sleep：

- 两个端口分配进程都在写入前读到相同空槽，均返回 21000–21009；第二个进程实际条件更新失败，却没有检查 rowcount。
- 两个管理员初始化进程都读到 admin_count=0，再分别授权；二者均返回 True。进程内 Lock 不能跨进程保护这个读写边界。
- 一个存活 worker 已发布 running 业务行、尚未注册 runner waiter；第二个 worker 启动后将该行改为 interrupted。没有 waiter 并不代表其 owner 已退出。

## 最小设计与明确限制

ScheduledTaskRun 当前只有业务运行 ID 与 session_id，没有能证明 worker 存活/死亡的持久身份。runner waiter 的 owner 是业务记录标识，并非另一个 worker 租约。父任务确认采用以下收窄方案：

1. 删除 SchedulerService 启动的全表清理以及无调用方的 mark_running_interrupted API。
2. 已注册运行继续由现有单点 runner recovery 接管。业务中断仍等待准确 ticket 的终态证据，在相同数据库事务中结算；保留 graceful shutdown 的取消语义。
3. 未注册/未知 owner 的运行保留 running，不把未知当作死亡，不自动重放，不从迟到的 run_end 重建成功结果。这类不完整记录可能需要人工核对；本次不添加 owner 列、租约表或无人调用的显式 ID 清理接口。
4. 端口分配以一条条件 UPDATE 认领完整连续块，检查 rowcount 必须等于整块大小。失败就回滚整笔事务，在新事务中重新读取用户已有块和空槽后重试，避免返回不存在的分配或遗留部分块。
5. SQLite 管理员初始化在第一次判定前执行 BEGIN IMMEDIATE，恢复原来跨连接的事务边界。授权来源、环境白名单、BO 管理员/非管理员、API key 禁止 bootstrap 的规则全部保留。

PG 的原有 advisory transaction lock 和 runner row lock 保留，不重做锁体系。没有 schema 或公共协议修改。

## 覆盖面与验收

扫描入口：app 启动创建 scheduler；scheduler 直接写业务 store；runner_business 结算；runner_lifecycle 接管已注册 waiter；端口池 ensure_user_block 的 warmup/renew 调用；auth 统一的管理员 bootstrap 判定。未使用生产数据库、用户电脑或真实宿主端口。

回归覆盖：

- 两个 scheduler 服务共享数据库，一方卡在创建到注册窗口，另一方重复启动不修改前者；随后原 owner 可正常完成。
- 注册 waiter 的 waiting/interrupted/settled 状态以及无 runner schema 的未知记录均不受 scheduler 启动影响。
- 已退出的注册 owner 仍由现有 runner recovery 中断、等待终态、幂等结算；重复启动和恢复不创建新会话。
- 两个真实 SQLite 分配进程同步读取相同/部分重叠候选，返回值互不重叠且与持久所有权严格一致。部分条件更新失败须全量回滚。
- 两个独立 SQLite 连接初始化管理员，均先执行 BEGIN IMMEDIATE，再判断管理员数量，只有一个获得 bootstrap 授权。
- SQL 路径证据：正常整块分配从 10 条 UPDATE 收敛为 1 条；已有新鲜块的快路径保持只读。恢复的数据库扫表与线程派发已删除，没有给协程热路径添加阻塞 IO。

验证命令与最终结果由本次提交的交付报告记录；PG 用既有 test_pg_portability / runner_lifecycle 测试，未配置隔离 PG 时明确标记跳过，不宣称真实 PG 已通过。

## 非目标

不更改授权策略、不增加租约系统、不自动重放副作用任务、不为未知 owner 猜测死亡、不改共享 CI、分片或根文档，不推送、不创建 PR、不合并。

## 实际验证结果

- `uv run --no-sync ruff check`（4 个修改后的生产模块与 3 个测试模块）：通过。
- `uv run --no-sync pytest -q tests/test_scheduler_service.py tests/test_scheduled_task_store.py tests/test_sqlite_allocation_races.py tests/test_sandbox_port_pool.py tests/test_biz_roles.py tests/test_runner_lifecycle.py tests/test_s1_business_settlement.py tests/test_auth_provision.py tests/test_pg_portability.py --run-process --timeout=30 -rs`：161 passed，52 skipped，10.86 秒。
- 跳过的 52 项全部需要隔离 PG 实例；本环境没有配置 BLADE_AGENT_TEST_PG_URL。已有 PG 锁分支通过无外部服务的执行路径单元检查；真实 PG 并发未运行。
- 所有 UV 命令使用 `UV_CACHE_DIR=/workspace/shared/uv-cache`，依赖由冻结 lockfile 安装。
