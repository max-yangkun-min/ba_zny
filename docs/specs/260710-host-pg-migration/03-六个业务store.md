# 03 · 六个业务 store（agent_board / factory v1 / factory v2 / vibe_coding / quick_scenarios / biz_role）

> 依赖：01（模型与 engine 注册表已就绪）。与 02 可并行。六个 store 相互独立，可按任意顺序、每个 store 一个提交。共同改造模式先读 §0，再看各 store 的差异条目。难度：quick_scenarios、biz_role 易；vibe_coding、factory_v2、agent_board 中；software_factory **难**（放最后做）。

## 0. 共同改造模式（每个 store 都适用）

1. 构造签名不变：`__init__(self, db_path: Path, conn: sqlite3.Connection | None = None)`（SoftwareFactoryStore 多的 `module_blueprints` 参数保留）。内部：
   - `conn is None` → `self._sessionmaker = db.get_sessionmaker(db_path)` + SQLite 分支跑 `_ensure_sqlite_legacy_columns()`。
   - `conn is not None` → StaticPool creator 旁路（照抄 PR #1206 `auth.py.__init__` 的成品写法），不进共享缓存。**该分支要先 `Base.metadata.create_all(engine, checkfirst=True)`**（测试注入 :memory: 连接时需要建表）。
2. `_connect/_connection` 上下文管理器删除，方法体改 `with self._sessionmaker() as s:`；原"方法末尾 commit"→`s.commit()`；原异常回滚语义由 session 上下文退出接管，但**显式路径**（如 AgentBoard `_connection` 的 except rollback）改为 try/except 里 `s.rollback()` 后 re-raise。
3. `with self._lock:` 保留与否：写方法保留（进程内互斥语义照旧，成本可忽略）；纯读方法可去。**例外**：带写副作用的"读"方法（懒种子、归档、回填——见各 store 条目）必须按写方法对待，保留锁 + 可写事务。
4. `PRAGMA table_info`+ALTER → `_ensure_sqlite_legacy_columns()`（补列清单在各 store 条目里）。CREATE TABLE 全删（01 接管）。
5. `lastrowid` → `s.add(obj); s.flush(); obj.id`，或 Core `insert().returning(Model.id)`（二选一，同一 store 内统一）。
6. `INSERT OR IGNORE` → `db.dialect_insert(s)(Model).on_conflict_do_nothing(index_elements=[...])`；`INSERT OR REPLACE` / `ON CONFLICT ... DO UPDATE` → `.on_conflict_do_update(index_elements=[...], set_=...)`。**`INSERT OR REPLACE` 的语义差异注意**：SQLite 的 REPLACE 是"删旧插新"（会重置未提及的列、触发级联删），`on_conflict_do_update` 是真 UPDATE——逐处核对被 REPLACE 的表是否有"依赖删旧插新"的隐藏行为（本六件套均无，import 路径覆盖全列，安全）。
7. 动态 SET（`_UNSET` sentinel 模式）→ 构造 `values` dict 时跳过 `_UNSET` 字段，`sa.update(...).values(**values)`。sentinel 语义（"不改" vs "改为 None"）保持。
8. 时间戳全部应用层 `datetime.now(timezone.utc).isoformat()`（现状已是，唯一例外 vibe_coding_deploy 见 §4）。
9. 每个 store 完成后：该 store 相关的既有测试全过 + ruff + pyright。

## 1. QuickScenarioStore（易，建议第一个做——验证模式）

- 文件：`host/src/blade_agent/host/quick_scenarios/store.py:30`。表 1 张，纯 CRUD，无 upsert/JOIN/动态 IN。
- 补列清单：`preview_urls_json TEXT DEFAULT '[]'`（store.py:81-84）。
- `lastrowid`（create）→ flush 后读 id。
- JSON 列（skills_json/preview_urls_json）保持 TEXT + Python dumps/loads，`_row_to_record`（:211）防御式解码不动。

## 2. AgentBizRoleStore（易）

- 文件：`host/src/blade_agent/host/agent_biz_role/store.py:46`。表 2 张，TEXT 主键（应用生成 `abr_<uuid12>`），无 lastrowid。
- 补列清单：runtime_provider, icon, instantiated, instantiated_agent_id, instantiated_at, instantiate_error（store.py:103-108）。
- `sync_builtin_solutions`（:137）现状是循环"SELECT EXISTS→INSERT"（非原子，并发可重复插）：改为 `dialect_insert(...).on_conflict_do_nothing(index_elements=['solution_id'])`——顺手修掉竞态，语义不变（有则跳过）。
- rowcount==0 → `raise KeyError(record_id)` 语义逐处保留（`db.rowcount(result)`）。
- update 是全列覆盖 UPDATE（无动态 SET），照翻。

## 3. FactoryV2Store（中）

- 文件：`host/src/blade_agent/host/software_factory_v2/store.py:92`。表 4 张，与 AgentBoard 同构但少 task_event。
- **行为变更点（必须写进 PR 描述）**：现网连接**未开 foreign_keys**（store.py:102 的 pragmas 只有 WAL），DDL 里声明的 `ON DELETE CASCADE`/`SET NULL` 从未生效；共享 engine 后 SQLite/PG 都会真正强制。前置条件：01 §6 的孤儿清理已跑。`delete_for_user` 若手工删子行，改为依赖级联（或保留手工删，两者结果一致，选保留手工删更稳——但要接受"父行删除时 FK 自动级联"在直接 SQL 操作下也会发生）。
- `seed_default_agents`（:255，`INSERT OR IGNORE` ×4）→ on_conflict_do_nothing(`project_id, agent_key`)。
- `list_agent_configs`（:270）读路径带懒种子写副作用：保留锁+可写事务（§0.3 例外）。
- 补列清单：task.description（schema.py:94）。
- `create`（:136）：INSERT project → 种子 ×4 → 回查，同一 session 原子。

## 4. VibeCodingConfigStore（中）

- 文件：`host/src/blade_agent/host/vibe_coding/store.py:35`。表 2 张。
- **`vibe_coding_deploy.created_at DEFAULT (datetime('now'))`**：ORM 模型不带 server_default（01 已定），`create_deploy_record`（:304）改为显式传 `created_at=now_iso`。
- `create_deploy_record` 的 `except sqlite3.IntegrityError` → `sqlalchemy.exc.IntegrityError`，try 包 execute。
- **端口分配竞态修复**（`create` :148、`get_or_allocate_deploy_port` :222）：现状"SELECT 已用端口→Python 找空位→UPDATE"读算写非原子。改为：
  - 进程内 `with self._lock:` 保留（单进程即安全）；
  - PG 分支追加 `s.execute(sa.text("SELECT pg_advisory_xact_lock(:k)"), {"k": 728316})`（新常量 `PG_VIBE_PORT_LOCK_KEY = 728316`，登记进 host/db.py 的锁 key 清单注释），跨进程串行化分配段；
  - 已用端口集合查询在同一事务内。
- `list_for_user`（:198）**JOIN `sessions` 表**：sessions 模型在 01 已全量落地，直接 `sa.select(...).join(SessionRow, SessionRow.id == VibeCodingConfig.session_id).where(SessionRow.user_id == uid)`。这是 host 表跨 store JOIN 的唯一案例，务必加 PG 冒烟覆盖。
- `delete_deploy_record`（:348）：SELECT release_path → DELETE → 回填 config 最新版本，多语句同一事务。
- `delete`（:417）：手工先删 deploy 再删 config 保留（FK 生效后也兼容）。
- 补列清单：config 的 coding_template/deploy_version/max_version（:109-120）、deploy 的 note。

## 5. AgentBoardStore（中）

- 文件：`host/src/blade_agent/host/agent_board/store.py:134`。表 5 张。唯一"长连接 + RLock + foreign_keys=ON"的 store——迁移后连接模型与其它 store 统一（sessionmaker），`close()` 方法保留为 no-op（或 dispose 注入 engine），调用方不改。
- `add_task_event`（:716）`ON CONFLICT(task_id, session_id, source_id) DO UPDATE` → on_conflict_do_update（该 UNIQUE 索引在 01 模型里）。
- `seed_default_agents`（:402，INSERT OR IGNORE + 升级 UPDATE）→ on_conflict_do_nothing + update，同一事务。
- **动态 IN**（`_archive_stale_done_tasks` :573）→ `Task.id.in_(ids)`。该方法是 `list_tasks` 的隐式写副作用：保留锁+可写事务。
- `create`（:244）：INSERT project → seed（多语句）→ 回查，同一 session。
- `_UNSET` sentinel 动态 SET ×3（update_for_user/update_agent_config/update_task）按 §0.7。
- lastrowid ×4 → flush 读 id。
- 补列清单：project 的 gitea_host/gitea_pat（:168-175）、task 的 description/origin_session_id（:153-160）、task_event 的 actor（:140-146，含 `UPDATE ... SET actor='user' WHERE kind='user_comment'` 数据迁移——保留在 SQLite 分支）。
- 调用面广（routes/agent_board*.py、agent_board_socket.py、bridge.py、socketio_handlers.py 等 10+ 文件）——但只要类 API 不变，调用方零改动；跑全量测试确认。

## 6. SoftwareFactoryStore（难，最后做）

- 文件：`host/src/blade_agent/host/software_factory/store.py:31`（932 行）+ `schema.py`。表 4 张，含复合 PK `(software_id, topic_key, module_key, sub_key)` 与复合 FK。
- **文件系统耦合确认**：`workspace_root = db_path.parent` 推导（store.py:47-68）。构造签名不变、传入路径不变（`workspace/.sessions.db`），所以 `db_path.parent` 仍指向 workspace——**该推导继续成立，零改动**，但在类 docstring 写明"db_path 除定位数据库外还承担 workspace 根定位，PG 模式下路径仍必须传真实 workspace/.sessions.db"。
- 7 处 upsert 逐个翻译：
  - `import_topic_module`（:424）/`import_shared_file`（:458）的 `INSERT OR REPLACE` → on_conflict_do_update（全列 set_，语义等价，见 §0.6 的核对说明）。
  - `create_or_update_shared_file`（:531）、`replace_topics_for_user` 内 4 处 ON CONFLICT（:644/:666/:716/:735）→ 对应 on_conflict_do_update/do_nothing。
  - `INSERT ... SELECT ... ON CONFLICT`（:637-681，topic/module key 搬迁）→ `sa.insert(...).from_select([...], select_stmt)` + on_conflict 子句（SQLAlchemy 方言 insert 支持 from_select；若写不顺，退化为"SELECT 到 Python 再批量 upsert"，行数小，可接受，二选一后加注释）。
- **`replace_topics_for_user`（:587）是数十语句大事务**：全部包在**一个** session 里（搬迁 ×2、动态 IN 批删 → `.in_()`、逐 topic/module upsert、UPDATE software.updated_at、回查），一次 commit。为它单写一条测试：构造 3 topic × 3 module，替换成交叉重命名的新集合，断言最终态与 SQLite 现实现一致。
- timeline_json 的 read-modify-write 状态机 ×4（:245/:290/:334/:820）：同一事务内 SELECT → json.loads → append → UPDATE；`_VALID_TRANSITIONS` 非法转换抛错语义保留。PG 多进程下该 read-modify-write 有丢更新窗口——加 `with_for_update()`（`is_postgresql` 分支）锁 module 行，SQLite 分支靠进程锁（现状等价）。
- 整表重建迁移（schema.py:115-159 的 `_new` 表 rename）：**仅保留在 SQLite 分支**的 legacy 逻辑里（老库升级路径），PG 由 Alembic 全量建。
- `import/export`（routes/_factory_import_export.py 直接 import 本类跨方法复用 store）：确认其复用方式在 sessionmaker 模式下仍成立（它复用的是 store 实例不是连接，成立；跑对应测试）。

## 7. 本包验收

- [ ] 六个 store 各自既有测试全过（SQLite）；全仓测试无回归
- [ ] PG 冒烟新增：每 store 一条核心往返 + `replace_topics_for_user` 终态一致性 + vibe_coding JOIN sessions + agent_board task_event upsert + factory_v2 级联删除（PG 下删 project 断言子行消失——新行为的显式确认）
- [ ] `grep -rn "import sqlite3" host/src/blade_agent/host/{agent_board,software_factory,software_factory_v2,vibe_coding,quick_scenarios,agent_biz_role}/` 仅剩类型注解/异常兼容处（目标：0 处裸用）
- [ ] pyright / ruff 全绿
