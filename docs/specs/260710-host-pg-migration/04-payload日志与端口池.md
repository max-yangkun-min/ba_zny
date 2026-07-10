# 04 · PayloadLogStore（停写迁移）+ SandboxPortPool（host_id 分区）+ 散落裸 SQL 点

> 依赖：01。本包是"最容易漏"的收尾块：两个特殊 store + 5 处绕过 store 的直连点。做完本包，全仓不应再有任何生产代码直连 `.sessions.db`。

## 1. PayloadLogStore（用户已拍板：schema 迁 PG，写入保持关闭）

文件：`host/src/blade_agent/host/sessions/payload_log_store.py`；wrapper：`host/src/blade_agent/host/llm/payload_log.py`。

### 1.1 明确不做的事

- `payload_log.py:82` 的 `should_log = False`（#1132 hotfix）**原样保留**，连同它的注释。复活写入不在本次范围（另立 issue，见 05 §4）。
- per-session asyncio 队列 + 单 worker 基建（`_queues/_workers`，payload_log_store.py:122-146）保留不删（复活时要用），仅内部 `_apply` 落库改 ORM。

### 1.2 要做的事

- 2 张表模型已在 01 落地（含 annotations 的 `ON DELETE CASCADE`、`anchor_offset/anchor_length` nullable）。
- store 全部方法 ORM 化：
  - `_insert`（:310-334）的 `seq = MAX(seq)+1 WHERE session_id` 子查询：保留等价写法（`sa.select(sa.func.coalesce(sa.func.max(...), 0) + 1)` 内联进 insert values）。写入现关闭，无竞态压力；复活时再改原子生成，代码处加 TODO 注释引用 issue。
  - annotations CRUD（:219-301，**在用**：payload 调试面板）逐个翻。
  - `purge_session`（:376-379，**在用**：cleanup_loop 每小时清 5 天前未 pin 会话）→ `sa.delete(LlmPayload).where(session_id==...)`；annotations 靠 FK 级联（PG 原生；SQLite 由共享 engine 的 foreign_keys=ON 保证——旧代码是自开连接手动打 pragma，行为等价）。
  - `query_cache_stats` 若含 `strftime('%s',...)`（:466 附近）：改 Python 侧计算或 `sa.func` 可移植写法。
  - `_migrate_add_stats_columns`（:437-447）与 `_ensure_annotation_nullable`（:520-555，重建表迁移）→ 收进 `_ensure_sqlite_legacy_columns()`（仅 SQLite 分支；nullable 重建那段照抄保留，它只对老库跑一次）。
- `for_workspace()`（:65-67）与 `engine.py:120` 的构造不变。
- 读取路由（`server/src/blade_agent/server/routes/payload_logs.py`）零改动（store API 不变）。
- 清理循环（`host/src/blade_agent/host/sessions/payload_cleanup.py`）零改动（调 index.find_stale_unpinned + store.purge_session，两者 API 都不变）。

### 1.3 验收

- [ ] 标注 CRUD 在 PG 上往返 + 级联删（purge 后 annotations 消失）
- [ ] cleanup_loop 相关测试通过
- [ ] `should_log` 仍为 False（grep 确认，防止顺手打开）

## 2. SandboxPortPool（用户已拍板：进 PG + host_id 分区）

文件：`server/src/blade_agent/services/sandbox_port_pool.py`。

### 2.1 host_id 设计

- 取值：`os.environ.get("BLADE_AGENT_HOST_ID") or socket.gethostname()`，模块级 `get_host_id()` 函数 + 进程内缓存。在 `.env.example` 增补说明（多实例部署时每台宿主机必须配唯一且稳定的 `BLADE_AGENT_HOST_ID`；单机默认 hostname 即可）。
- 表结构（01 已定）：`sandbox_port_pool` PK `(host_id, host_port)`；`sandbox_port_change_notifications` PK `(host_id, session_id)`。
- **所有查询/写入一律带 `WHERE host_id = :h`**——包括预填、分配、释放、回收、reconcile、通知读写。漏一处就是跨机污染。
- SQLite 存量库兼容（01 §2 的例外条款）：老表无 host_id 列 → `_ensure_sqlite_legacy_columns` 补 `host_id TEXT NOT NULL DEFAULT ''`，随后 `UPDATE ... SET host_id = :h WHERE host_id = ''` 回填本机；SQLite 不改 PK（单机语义等价）。

### 2.2 逐段翻译

- 预填 5001 行空槽（:107-114，`INSERT OR IGNORE` 21000..25000）→ `dialect_insert(...).on_conflict_do_nothing(index_elements=['host_id','host_port'])`，**首次见到本 host_id 时才跑**（`SELECT COUNT(*) WHERE host_id=:h` == 0 时批量插，executemany）。
- `allocate`（:117-195）的 `BEGIN IMMEDIATE` 写锁：
  - SQLite 分支：进程内 `threading.Lock`（单进程部署等价，现网 uvicorn 单 worker）；
  - PG 分支：事务开头 `SELECT pg_advisory_xact_lock(728315)`（新常量 `PG_PORT_POOL_LOCK_KEY = 728315`，登记进 host/db.py 锁 key 注释：728312=bh、728313=ba alembic、728314=ba admin bootstrap、728315=ba 端口池、728316=ba vibe 端口）。
  - 分配流程照抄：幂等返回已绑定 → 查空闲（`session_id IS NULL AND host_id=:h`）→ `_first_contiguous_block_with_probe` 连续块 + 本机 bind() 探测（**探测逻辑零改动**，:359-404）→ 不足则同事务 `_reclaim_within_txn` → 仍不足抛 `SandboxPortPoolExhausted` → `UPDATE ... WHERE host_id=:h AND host_port=:p AND session_id IS NULL` 占用（rowcount 校验）。
- `release`（:197-215）/`reconcile`（:235-252）/`reclaim_ports`（:254-318）同模式翻译。reconcile 与 reclaim 里的 **JOIN sessions**（`session_id NOT IN (SELECT id FROM sessions)`、`ORDER BY s.last_sequence ASC` 挑不活跃会话）：sessions 模型 01 已落地，同库直接 JOIN，语义不变。
- 通知表 `INSERT OR REPLACE`（:310-316）→ on_conflict_do_update（PK host_id+session_id）。
- `consume_port_change_notification`（:320-340，现仅测试用）一并 ORM 化，供 §3 的 chat_hooks 复用（生产改走它，消灭裸 SQL）。

### 2.3 验收

- [ ] PG 冒烟：同 host 分配→释放→再分配复用；两个不同 host_id 各自分配互不可见；耗尽→回收→重试路径；通知写入与消费
- [ ] SQLite 老库补列+回填测试（构造无 host_id 列的旧表）
- [ ] 启动 reconcile（app.py:438）在 PG 下跑通

## 3. chat_hooks 通知读取（裸 SQL 点 #1）

`host/src/blade_agent/host/orchestrator/chat_hooks.py:112-174` `PortChangeNotificationHook`：
- 现状 `sqlite3.connect(self.db_path)` 裸查通知表+端口表并 DELETE（:149-174）。
- 改为构造时注入 `SandboxPortPool` 实例（或 db_path 内部 `db.get_sessionmaker`），逻辑走 store 的 `consume_port_change_notification` + 端口查询方法。装配点 `chat.py:807-812`（"仅当 .sessions.db 存在才挂钩子"的判断改为"总是挂"——PG 模式下没有该文件；用 store 是否可用判断）。
- 注入的一次性 `[SYSTEM] 端口已变更` 消息语义零改动。

## 4. manager.read_sandbox_ports（裸 SQL 点 #2）

`host/src/blade_agent/host/sessions/manager.py:312-339`：
- 现状函数内 `import sqlite3` + `sqlite3.connect(workspace/.sessions.db)` 读 `sandbox_port_pool`。
- 改为 `db.get_sessionmaker(self._workspace / ".sessions.db")` + ORM select（带 `host_id = get_host_id()` 过滤）。下游 `_engine_runtime.py:158`、`chat.py:351`、`sessions_helpers.py:261`、`port_context.py:24` 全部经此函数，改一处即覆盖——但要逐个跑到（拉起本地服务点一次预览端口路径）。

## 5. 残余直连清扫（终检）

做完本包后执行并清零：

```bash
grep -rn "sqlite3.connect" host/src server/src --include="*.py"      # 目标：0 处生产代码
grep -rn "connect_sqlite" host/src server/src --include="*.py"       # 目标：仅 sqlite_utils.py 自身定义
grep -rn "\.sessions\.db" host/src server/src --include="*.py"       # 目标：仅作为 db_path 传参出现
```

- `host/src/blade_agent/host/sqlite_utils.py`：所有调用方消失后**保留文件但加 deprecation docstring**（外部/测试可能引用；下一个大版本再删）。
- `_engine_session_create.py` 的 `sqlite3.IntegrityError`（02 §6 已改）复查。

## 6. 本包验收汇总

- [ ] §1.3 / §2.3 全勾
- [ ] §5 三条 grep 达标
- [ ] 全仓测试 + ruff + pyright 全绿
