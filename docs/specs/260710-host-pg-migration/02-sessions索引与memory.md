# 02 · SessionIndex + MemoryStore（共享连接簇的整体改写）

> 依赖：01。这是全项目**最高风险**的工作包：`sessions` 表在聊天流式路径上被高频读写，`memories` 与它共享同一条连接和锁，`_session_search` 又直接摸这俩私有句柄。三者必须在同一个提交序列里一起改完，中间态不可运行。

## 1. 现状结构（改写前必读）

- `SessionIndex`（`host/src/blade_agent/host/sessions/index.py:39`）：构造时开**一条长连接** `self._conn = connect_sqlite(workspace/.sessions.db, WAL, busy_timeout=5000)`（index.py:63-66）+ 一把 `self._lock = threading.Lock()`（:58）。**所有**方法 `with self._lock:` 串行化。
- `MemoryStore`（`memory/store.py:45`）：构造签名 `__init__(conn, lock)`，由 `engine.py:177-181` 把 `index._conn/index._lock` 透传进来——**同连接同锁**。
- `_session_search.py`：`_title_match_query/_title_match_count/_content_scan_candidates` 直接 `with index._lock: index._conn.execute(...)`（:156-158, 178-181, 209-211）。
- 好消息（调研确认）：SessionIndex **零 `lastrowid`**（主键全部业务生成 TEXT）、**零动态 IN 拼接**、唯一 upsert（`upsert_extra_info`）已是 PG 兼容的 `ON CONFLICT(session_id) DO UPDATE` 写法。

## 2. SessionIndex 改写

### 2.1 构造与连接

```python
class SessionIndex:
    def __init__(self, workspace: Path) -> None:
        self._workspace = workspace
        self._db_path = workspace / ".sessions.db"
        self._lock = threading.Lock()            # 保留：进程内序号块缓存等仍需要
        self._sessionmaker = db.get_sessionmaker(self._db_path)
        if db.is_sqlite(self._db_path):
            self._ensure_sqlite_legacy_columns()   # 增量列 + entry_type 迁移 + task_index 回填
        self._sequence_blocks: dict[str, tuple[int, int]] = {}
```

- 原 `_ensure_schema/_ensure_column/_ensure_share_schema/_ensure_extra_info_schema` 的 CREATE 部分删除（01 的 create_all/Alembic 接管）；`ALTER ADD COLUMN` 补列清单 + `_migrate_entry_type_to_template_id` + task_index 回填保留进 `_ensure_sqlite_legacy_columns`（`INSERT OR IGNORE` → `dialect_insert(...).on_conflict_do_nothing()`）。
- 补列清单（从 index.py 的 `_ensure_column` 调用逐条抄）：model, shared, primary_skill_id, bound_skill_id, replay_state, last_sequence, is_pinned, pinned_at, is_example, memory_enabled, is_persistent, is_headless, session_env, compaction_ratio, workspace_id, disable_tools_json（+ 现网还有的其它列，以代码为准）。

### 2.2 方法逐个翻译

全部 ~25 个方法按下表模式翻译，**每个方法保持"开 session→执行→commit"独立事务**（对应原"单语句+commit"），多语句写放同一个 session：

| 原 SQL 模式 | 目标写法 |
|---|---|
| 单行 SELECT（get :503）| `s.execute(sa.select(*COLS).where(Session.id==sid)).first()` |
| 列表+过滤（list :556, _build_filters :509-541）| 过滤条件转 `sa.and_/or_`，LIKE 保留 `Column.like(pattern, escape='\\')`，`ORDER BY is_pinned DESC, pinned_at DESC, created_at DESC` 照抄 |
| 各 update_xxx 单列 UPDATE | `sa.update(Session).where(...).values(...)`，注意 `set_pinned`（:425）**不动 updated_at** 的语义保留 |
| `bind_skill_once`（:470-474）条件更新 | `sa.update(...).where(Session.id==sid, Session.bound_skill_id.is_(None))` + `db.rowcount(result)` 判定；`release_bound_skill`（:493-497）同构回滚路径**必须保留**（DB 胜出但 primary-skill.json 文件写失败时回滚） |
| `delete`（:861-876）删 4 表 | 同一 session 内 4 条 delete + 一次 commit（保持原子）；不改用 FK 级联（sessions 与子表间现网无 FK，维持现状） |
| `create_share`（:669-682）IntegrityError 重试循环 | try 包 `s.execute(insert)`（**不是包 commit**），捕 `sqlalchemy.exc.IntegrityError` → `s.rollback()` → 换 token 重试，≤5 次 |
| `upsert_extra_info`（:730-759）跨 2 表 | 同一 session：`dialect_insert(s)(ExtraInfo).on_conflict_do_update(index_elements=['session_id'], set_=...)` → `delete(TaskIndex).where(...)` → 批量 insert → commit |
| `find_extra_info_by_task_id`（:788-793）JOIN | `sa.select(...).join(...)` 照抄 |
| `find_stale_unpinned`（:620-623）| `Session.updated_at < cutoff_iso` —— TEXT 时间戳字符串比较，两库语义一致，保持 |
| 读回转换 | `_index_serialization.py` 的 row↔模型逻辑不动；注意 ORM 若把 Boolean 读成 bool，`bool(...)` 包裹仍幂等 |

统一约定（照抄 PR #1206 的 scheduled_tasks.py 成品模式）：
- 用**位置列 select**（`sa.select(Model.col1, Model.col2, ...)` + 下标读取），规避 pyright 对老式 Column 声明的实例级收窄问题。
- `db.rowcount(result)` 统一取 rowcount。

### 2.3 `threading.Lock` 的留与去

- DB 串行化不再需要进程锁（连接池 + 事务接管），**但**：`_sequence_blocks` 字典的读写、以及"检查块→耗尽则落库预留"的复合操作仍需 `self._lock` 保护（进程内多线程）。
- 结论：`next_sequence/current_sequence/_reserve_sequence_block` 保留 `with self._lock:`；其余方法删除锁（逐个删，跑一遍全量测试）。

## 3. 消息序号（用户已拍板：块缓存保留，落库改 RETURNING）

`_reserve_sequence_block`（index.py:825-843）现状是 `UPDATE ... SET last_sequence=last_sequence+512` 后**另一条** `SELECT`，改为原子单语句：

```python
stmt = (
    sa.update(SessionRow.__table__)
    .where(SessionRow.__table__.c.id == session_id)
    .values(last_sequence=SessionRow.__table__.c.last_sequence + self._SEQUENCE_BLOCK_SIZE)
    .returning(SessionRow.__table__.c.last_sequence)
)
row = s.execute(stmt).first()
if row is None:
    s.rollback()
    raise KeyError(f"Session '{session_id}' not found")   # 语义与措辞保持
s.commit()
ceiling = int(row[0])
return (ceiling - self._SEQUENCE_BLOCK_SIZE + 1, ceiling)
```

- 现网值：`_SEQUENCE_BLOCK_SIZE = 512`，UPDATE 增量就是同一个常量（参数化传入，index.py:814,827-830）；区间计算 `(ceiling - SIZE + 1, ceiling)` 照抄（index.py:842-843）。
- SQLite RETURNING 需 ≥3.35：Python 3.12 内置 3.45+，在函数 docstring 里注明这一版本前提。
- `current_sequence`（:845-858）逻辑不变（优先内存块，否则读库）。

## 4. `_session_search.py` 重写

- 阶段 1 的三处裸 SQL（:127-158, 161-182, 185-211）改为通过 `index` 暴露的查询入口执行。推荐在 SessionIndex 上加**一个**受控入口而不是暴露 sessionmaker：
  ```python
  def run_select(self, stmt) -> list[Row]:
      with self._sessionmaker() as s:
          return list(s.execute(stmt).all())
  ```
  搜索模块用 ORM 构造 `LOWER(intent) LIKE :q ESCAPE '\'`（`sa.func.lower(Session.intent).like(pattern, escape='\\')`）与 `NOT LIKE` 候选查询，复用 `_build_filters` 翻译后的条件构造函数（把 `_build_filters` 改造成返回 SQLAlchemy 条件列表，两处共用）。
- 阶段 2（jsonl 扫描）与分页合并逻辑**一行不改**。
- `CONTENT_SCAN_CANDIDATE_CAP=200`、`2MB` 预算等常量不动。

## 5. MemoryStore 改写

### 5.1 构造签名变更（全项目唯一允许改签名的地方）

```python
class MemoryStore:
    def __init__(self, db_path: Path, conn: sqlite3.Connection | None = None) -> None:
```

- 与其它 store 对齐（db_path + 可选 conn 注入）。`engine.py:177-181` 的构造改为 `MemoryStore(self._workspace / ".sessions.db")`——不再摸 `index._conn/_lock`。
- 全仓 grep `MemoryStore(` 确认所有构造点（含测试、`_engine_fork_helper.py`）同步更新；外部注入路径（`engine.__init__` 形参 `memory_store=`）签名不变。
- "memory 写与 sessions 写互斥"的旧锁语义**不保留**——它是共享单连接的副作用而非业务需求，PG/池化后由行级事务天然接管；在 PR 描述中明说这一点。

### 5.2 SQL 翻译要点

- 常规 CRUD/分页/LIKE（store.py:122-677）按 02 §2.2 模式翻。动态 SET 拼接（`update` :526-530）改 `sa.update(...).values(**fields)`。
- **`_SCORE_SQL`（:201-211）废除**：`julianday('now')`、标量 `MIN(a,b)` 都是 SQLite 方言。改为 **Python 侧打分**：`_query_with_score`/`list_for_injection`/`evict` 先按 WHERE 条件取出候选行（该表每 user ≤100 行 + 淘汰上限 `_EVICTION_LIMIT=100`，全取无压力），在 Python 里算 `score = f(hit_count, age_days)`（公式照抄 SQL 语义）排序/截断。给打分函数写单测：同一批构造数据，新旧实现排序一致。
- `_evict_locked`（:701-724）同样改 Python 侧选出保留集后 `Memory.id.notin_(keep_ids)` 删除。
- 构造期回填 UPDATE（:82-100）留 SQLite 分支 + 先查后跑（01 §4）。

### 5.3 不变的东西

- mem0/Chroma 向量层（service.py）与 `mem0_id` 关联**零改动**——它挂在 store 之上，不碰 SQL。
- scope/owner/record_type 语义、路由校验（routes/memories.py）零改动。

## 6. Engine / 其它调用点接线

- `engine.py:177-181`：见 §5.1。
- `_engine_session_create.py:119/299`：`sqlite3.IntegrityError` → `sqlalchemy.exc.IntegrityError`（判会话 id 撞车）。确认这两处捕获包住的是 execute。
- `SessionManager`（manager.py）薄封装方法零改动（透传 index）。
- DB↔文件系统编排（create_session/delete_session 的 mkdir/rmtree 顺序、best-effort 语义，manager.py:262-307/533-543）**保持现状**，不引入两阶段提交。

## 7. 本包验收

- [ ] 全部既有 sessions/memory/搜索/分享相关测试通过（SQLite）
- [ ] 新增 PG 冒烟（并入 tests/test_pg_portability.py）：会话 CRUD 往返；`bind_skill_once` 竞态（两次调用只一次成功）+ `release_bound_skill` 回滚；`upsert_extra_info` 跨表原子性；`create_share` token 撞车重试；`next_sequence` 连续取号 1100 次跨 3 个块不重号（PG 上）；memory add/query/evict 排序与 SQLite 一致
- [ ] 打分函数新旧一致性单测
- [ ] pyright / ruff 全绿；`grep -n "_conn\|_lock" host/src/blade_agent/host/sessions/_session_search.py` 无私有句柄残留
