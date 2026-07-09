# 工作包 03:ScheduledTask / ProdSolution / WorkspaceAssistant / Multica ORM 化

> 前置:01 完成。与 02 可并行(不同文件、共享 `db_models.py`——若并行,先在 `db_models.py` 各自加自己的模型,注意合并)。
> 通则(每个 store 都适用):`__init__(db_path[, conn=None])` 签名不变;`conn` 参数保留但忽略;内部 `self._sessionmaker = db.get_sessionmaker(db_path)`;时间戳维持**应用层 ISO 文本**(`datetime.now(timezone.utc).isoformat()`),不迁 TIMESTAMPTZ;JSON 维持 **TEXT + json.dumps(ensure_ascii=False)**,不迁 JSONB;dataclass/异常/模块级常量与函数全部原样保留。

---

## 1. ScheduledTaskStore(`server/src/blade_agent/server/scheduled_tasks.py`,595 行)

### 1.1 ORM 模型(照抄进 db_models.py)

```python
class ScheduledTask(Base):
    __tablename__ = "scheduled_tasks"
    __table_args__ = (
        sa.Index("idx_scheduled_tasks_user", "user_id"),
        sa.Index("idx_scheduled_tasks_due", "enabled", "next_run_at"),  # 调度热路径
    )
    id = sa.Column(sa.Text, primary_key=True)          # 应用生成 uuid4 hex,无自增
    user_id = sa.Column(sa.Text, nullable=False)
    title = sa.Column(sa.Text, nullable=False)
    prompt = sa.Column(sa.Text, nullable=False)
    cron = sa.Column(sa.Text, nullable=False)
    timezone = sa.Column(sa.Text, nullable=False)
    enabled = sa.Column(sa.Boolean, nullable=False)    # 原 INTEGER 0/1;sqlite 上 Boolean 也存 0/1,存量兼容
    expires_at = sa.Column(sa.Text, nullable=True)     # ISO 文本
    skip_confirmations = sa.Column(sa.Boolean, nullable=False)
    model = sa.Column(sa.Text, nullable=True)
    next_run_at = sa.Column(sa.Text, nullable=True)
    last_run_at = sa.Column(sa.Text, nullable=True)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class ScheduledTaskRun(Base):
    __tablename__ = "scheduled_task_runs"
    __table_args__ = (
        sa.Index("idx_scheduled_task_runs_task", "task_id"),
        sa.Index("idx_scheduled_task_runs_user", "user_id"),
    )
    id = sa.Column(sa.Text, primary_key=True)
    task_id = sa.Column(
        sa.Text, sa.ForeignKey("scheduled_tasks.id", ondelete="CASCADE"), nullable=False
    )
    user_id = sa.Column(sa.Text, nullable=False)
    session_id = sa.Column(sa.Text, nullable=True)
    status = sa.Column(sa.Text, nullable=False)
    error = sa.Column(sa.Text, nullable=True)
    triggered_at = sa.Column(sa.Text, nullable=False)
    finished_at = sa.Column(sa.Text, nullable=True)
```

命名冲突注意:模块里已有 dataclass `ScheduledTask`(scheduled_tasks.py:36)/`ScheduledTaskRun`(:54)——**db_models 里的 ORM 类换名**(如 `ScheduledTaskRow`/`ScheduledTaskRunRow`)或用模块前缀引用,dataclass 返回类型不变。

### 1.2 关键语义(必须保真)

- **`list_due`/`claim_due` 用 ISO 文本的字符串比较** `next_run_at <= ?`(:432-434, :459-460)——字典序=时间序依赖 TEXT 列,这就是不迁 TIMESTAMPTZ 的原因。译成 `Column <= iso_str` 即可(仍是字符串比较,两库一致)。
- **`claim_due` 的乐观领取**(:441-478):SELECT → `compute_next_run` → 条件 UPDATE(`enabled=1 AND next_run_at<=? AND (expires_at IS NULL OR expires_at>?)`)→ `rowcount==0` 判被抢。**保持"条件 UPDATE + rowcount"模式**(Core `update().where(...)`,`result.rowcount`),不要改成 `FOR UPDATE SKIP LOCKED`(行为要和现有 13 个测试逐一对上)。
- **FK `ON DELETE CASCADE`**(:239):测试 `test_foreign_key_cascade_removes_runs`(tests/test_scheduled_task_store.py:241-255)**手动执行 `DELETE FROM scheduled_tasks` 验证级联**,且直接调私有 `store._connection()`(:245,249)。两个要求:①01 的 sqlite 监听器必须开 `foreign_keys=ON`;②**保留一个 `_connection()` contextmanager**,内部 `engine.raw_connection()` 返回 DBAPI 连接(sqlite3 连接支持 `.execute("... ?")`),让该测试原样通过。
- 锁:`self._lock = threading.Lock()`(:187),**写方法持锁**(create/update/delete/claim_due/create_run/finish_run/mark_running_interrupted),读方法不持——逐一对应,别改。
- 状态机:run status `running` + terminal `{completed,failed,skipped,interrupted}`(:19-20);`error` 截断 2000(:21);`delete` 先删 runs 再删 task 同事务(:394-400,ORM 下 FK cascade 也行,但显式两条 DELETE 更贴原状);rowcount==0 抛 `ScheduledTaskNotFound`。
- 模块级函数 `validate_cron`(:123)/`validate_timezone`(:131)/`compute_next_run`(:164)被测试直接 import——**不动**。
- 调度方 `SchedulerService`(scheduler.py):启动 `mark_running_interrupted`(:43)、60s tick(`list_due`→`claim_due`→`has_running_run`→`create_run`→`finish_run`)——这些是热路径,PG 冒烟必须覆盖 claim 竞争语义。

### 1.3 测试

`tests/test_scheduled_task_store.py`(13)、`tests/test_scheduler_service.py`(9)、`tests/test_scheduled_tasks_route.py`(6)——全部无改动通过(唯一可接受的例外:`_connection()` 形态若实在无法兼容,允许最小化调整该测试,并在 PR 里说明)。

---

## 2. ProdSolutionStore(`server/src/blade_agent/server/prod_solution_store.py`,1072 行)——本包最难

### 2.1 ORM 模型

```python
class ProdSolution(Base):
    __tablename__ = "prod_solution"
    id = sa.Column(sa.Text, primary_key=True)          # ps_{uuid4hex[:12]}
    name = sa.Column(sa.Text, nullable=False)
    description = sa.Column(sa.Text, nullable=True)
    status = sa.Column(sa.Text, nullable=False, server_default="draft")   # draft/published
    current_dag_version = sa.Column(sa.Integer, nullable=False, server_default=sa.text("0"))
    current_architecture_version = sa.Column(sa.Integer, nullable=False, server_default=sa.text("0"))
    created_by = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)
    # —— 以下 6 列是历史 _ensure_column 补的(prod_solution_store.py:127-133) ——
    session_id = sa.Column(sa.Text, nullable=True)                          # legacy
    ai_assist = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())      # legacy
    flow_session_id = sa.Column(sa.Text, nullable=True)
    flow_ai_assist = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    architecture_session_id = sa.Column(sa.Text, nullable=True)
    architecture_ai_assist = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())


class ProdSolutionDag(Base):
    __tablename__ = "prod_solution_dag"
    __table_args__ = (
        sa.UniqueConstraint("prod_solution_id", "version", name="uq_prod_solution_dag_version"),
        sa.Index("idx_prod_solution_dag_solution_version",
                 "prod_solution_id", sa.text("version DESC")),
    )
    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)  # 原 AUTOINCREMENT;纯代理键,业务从不读
    prod_solution_id = sa.Column(sa.Text, nullable=False)
    version = sa.Column(sa.Integer, nullable=False)
    nodes_json = sa.Column(sa.Text, nullable=False)
    edges_json = sa.Column(sa.Text, nullable=False)      # 遗留,恒 '[]'
    viewport_json = sa.Column(sa.Text, nullable=True)
    change_message = sa.Column(sa.Text, nullable=True)
    change_type = sa.Column(sa.Text, nullable=False)     # save/workspace/publish/rollback
    rollback_from_version = sa.Column(sa.Integer, nullable=True)
    is_published = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    created_by = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)

# ProdSolutionArchitecture:与 ProdSolutionDag 列完全相同,表名 prod_solution_architecture,
# UNIQUE 与索引同构(uq_prod_solution_architecture_version / idx_..._solution_version)。
```

`sa.text("version DESC")` 的降序索引若 autogenerate 不稳,写成普通 `sa.Index("...", "prod_solution_id", "version")` 也可接受(两库查询计划差异可忽略,PR 里注明)。

### 2.2 sqlite 分支的历史迁移(必须保留,只在 sqlite 跑)

对应 `_ensure_schema` 现状,顺序执行:
1. `DROP TABLE IF EXISTS prod_solution_agent_binding_item / prod_solution_agent_binding`(:125-126,废弃表清理)。
2. 补列(原 `_ensure_column`,PRAGMA table_info 探测,:127-133):6 个列(见模型注释)+ `current_architecture_version`。sqlite 分支保留 PRAGMA 写法或改 `sa.inspect(engine).get_columns(...)` 均可。
3. 数据回填(:134-167):
   - `UPDATE prod_solution SET flow_session_id=COALESCE(flow_session_id, session_id), flow_ai_assist=CASE WHEN flow_ai_assist=0 AND ai_assist=1 THEN 1 ELSE flow_ai_assist END`;
   - **`INSERT OR IGNORE INTO prod_solution_architecture ... SELECT ...`**:给 `current_architecture_version=0` 的旧方案补 version 1 初始架构,默认根节点 JSON `[{"id":"root","name":"组织","parent_id":null,"dashed_parent_ids":[]}]`、默认 viewport `{"x":0,"y":0,"zoom":1}`(:144-148);
   - `UPDATE ... SET current_architecture_version=1`(:161-167)。
4. **PG 分支完全没有这些**:全新库无历史数据,Alembic baseline 只建表。

### 2.3 `BEGIN IMMEDIATE` ×6 的替换(:344,383,451,574,655,852)

原意图:写路径先抢 SQLite 写锁,防 read-modify-write(查 current_version → +1 写入)交错。替换方案(两层):
- **进程内**:给 store 加 `self._write_lock = threading.Lock()`,所有原 BEGIN IMMEDIATE 的方法(delete/save_dag/publish_dag/save_architecture/publish_architecture/_rollback_document_version)持锁——单 uvicorn 进程下与 IMMEDIATE 等价。
- **PG 跨进程**:这些方法的事务开头对 `prod_solution` 行 `SELECT ... FOR UPDATE`(`session.get(ProdSolution, sid, with_for_update=True)`);sqlite 分支不需要(单进程+锁已覆盖)。
- 兜底:`UNIQUE(prod_solution_id, version)` 约束仍在,竞争插同 version 会 IntegrityError——保留现有 `ValueError("version_conflict")` 语义(routes 映射 409,tests/test_prod_solution_routes.py:173)。

### 2.4 其它保真点

- 乐观并发:`base_version != current_version → ValueError("version_conflict")`(:392-394,:583-585)。
- publish 前 `UPDATE ... SET is_published=0(False) WHERE prod_solution_id=?` 保证单一 published(:486,689)。
- `KeyError` → 404、owner(`user_id`)过滤逻辑不变。
- `_normalize_architecture_nodes`(:898-927,legacy edges→parent_id 读取时迁移)是纯 Python,不动。
- `conn` 注入双模式(:33,:47-57):`conn` 参数保留但忽略(deps 与测试都用默认模式)。
- 布尔读写点(`int(...)`/`bool(row[...])`,:226-230,:533,:744,:947-963)随 ORM 属性化自然消失,返回 dict 的字段名和类型(bool)保持。

### 2.5 测试

`tests/test_prod_solution_routes.py`(8,含 CRUD/版本历史/回滚/隔离/409/校验)。迁移后必须原样绿。

---

## 3. WorkspaceAssistantSessionStore(`server/src/blade_agent/server/workspace_assistant_store.py`,118 行)——最简单

### 3.1 ORM 模型

```python
class ProdWorkspaceAssistantSession(Base):
    __tablename__ = "prod_workspace_assistant_session"
    __table_args__ = (
        sa.Index("idx_prod_workspace_assistant_session_session", "session_id"),
    )
    user_id = sa.Column(sa.Text, primary_key=True)
    workspace_id = sa.Column(sa.Text, primary_key=True)
    biz_role_id = sa.Column(sa.Text, primary_key=True)
    session_id = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)
```

### 3.2 要点

- `upsert_session`(:96):`ON CONFLICT(user_id,workspace_id,biz_role_id) DO UPDATE SET session_id=excluded.session_id, updated_at=excluded.updated_at`(:111-113)→ 01 的 `dialect_insert` 直译;**`created_at` 冲突时不更新**(仅首插保留)——别漏。
- `get_session` 未命中返回**占位 dict**(session_id/created_at/updated_at=None,:78-86),不是 None——保持。
- **现状无任何直接单测**(仅 route 级 `tests/test_prod_workspaces_route.py` 15 个间接覆盖)——**本包要求新增** `tests/test_workspace_assistant_store.py`:upsert 新建 / upsert 更新(created_at 不变、updated_at 变)/ get 未命中占位。

---

## 4. AgentPlatformService(`server/src/blade_agent/services/multica.py`,640 行)——只迁 DB 部分

### 4.1 边界(最重要)

**只动这些**(DB 层):`_ensure_schema`(:57)、`_ensure_column`(:88)、`_get_cached_by_user_id`(:222)、`_get_cached_by_email`(:236)、`_save_mapping`(:271)、`_connection`(:46)。
**零改动**(HTTP/subprocess):`run_command_json`(:105)、`run_command`(:139)、`list_system_users`(:175)、`create_system_user`(:189)、`_create_or_reuse_bladeai_pat`(:417)、`_find_system_user`(:389)、`_server_url`/`_system_token`。
**混合方法**(`ensure_user_token` :451、`ensure_user_token_with_validation` :477、`repair_user_token` :528、`check_cached_user_token` :595):签名/返回完全不变,只是内部调的 DB 私有方法换了实现。
别名 `MulticaService = AgentPlatformService`(:640)保留。

### 4.2 ORM 模型

```python
class MulticaUserTokenMap(Base):
    __tablename__ = "multica_user_token_map"
    __table_args__ = (
        sa.Index("idx_multica_user_token_email", "email"),
        sa.Index("idx_multica_user_token_identity", "email", "name"),
    )
    user_id = sa.Column(sa.Text, primary_key=True)
    email = sa.Column(sa.Text, nullable=False, server_default="")
    name = sa.Column(sa.Text, nullable=False, server_default="")
    token = sa.Column(sa.Text, nullable=False, server_default="")
    pat_id = sa.Column(sa.Text, nullable=False, server_default="")
    token_prefix = sa.Column(sa.Text, nullable=False, server_default="")
    token_hash = sa.Column(sa.Text, nullable=False, server_default="")
    expires_at = sa.Column(sa.Text, nullable=True)
    last_used_at = sa.Column(sa.Text, nullable=True)
    last_verified_at = sa.Column(sa.Text, nullable=True)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)
```

sqlite 老库补列(原 `_ensure_column`,:76-77):`token_hash`、`last_verified_at`——sqlite 分支保留。

### 4.3 `_save_mapping` 的精确语义(:271-327,单事务保真)

同一把 **RLock**(:42,可重入——`ensure→repair→save` 链依赖,不能换 Lock)+ 单事务内:
1. 查现有 `created_at`:`ORDER BY CASE WHEN user_id=? THEN 0 ELSE 1 END, updated_at DESC LIMIT 1`(:288-296;普通 SQL,`sa.case()` 直译)——有则保留原 created_at,无则 now(:297)。
2. `DELETE FROM ... WHERE user_id != ? AND email = ?`(:298-304,同 email 旧 user_id 记录清理,保证 email 唯一映射)。
3. 原 `INSERT OR REPLACE`(:305-311)→ `dialect_insert` 的 `on_conflict_do_update(index_elements=["user_id"], set_={全部非主键列})`(REPLACE=整行覆盖,DO UPDATE 全列 set 等价;此表无 FK,无 REPLACE 的删插副作用差异)。
4. 一次 commit。

### 4.4 测试

现状 **DB 层零直接覆盖**(route 测试全用 FakePlatformService mock)。**本包要求新增** `tests/test_multica_store.py`:
- `_save_mapping` 新建/覆盖(created_at 保留)/同 email 换 user_id(旧行被删);
- `_get_cached_by_user_id` / `_get_cached_by_email`(多行取 updated_at 最新);
- 老库缺 `token_hash`/`last_verified_at` 列时的自动补列。

---

## 5. 本包验收清单

- [ ] 现有测试原样绿:`test_scheduled_task_store.py`(13)、`test_scheduler_service.py`(9)、`test_scheduled_tasks_route.py`(6)、`test_prod_solution_routes.py`(8)、`test_prod_workspaces_route.py`(15)。
- [ ] 新增测试:workspace_assistant(≥3)、multica DB 层(≥5)。
- [ ] FK 级联测试(`test_foreign_key_cascade_removes_runs`)在 sqlite 下原样通过(依赖 01 的 `foreign_keys=ON` 监听器 + `_connection()` 兼容 shim)。
- [ ] 老 sqlite 库兼容:构造缺 prod_solution 六个补列/缺 multica 两列的库 → 启动自动补齐 + 架构 v1 回填正确。
- [ ] `grep -rn "sqlite3\|connect_sqlite" <四个目标文件>` = 0(注释除外)。
- [ ] PG 冒烟(04 定义)覆盖:claim_due 抢占语义、FK 级联、prod_solution save/publish/rollback 版本链、workspace_assistant upsert、multica email 唯一映射。
