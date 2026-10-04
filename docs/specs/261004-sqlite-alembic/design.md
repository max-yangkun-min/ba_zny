# SQLite 与 PostgreSQL 共用 Alembic

关联：#3269，父项 #3262。

## 所有权与边界

`host/db.py` 在返回任何共享 store 的 sessionmaker 前准备 schema；普通 store
构造不再执行 SQLite 补列。Go 仍只等待，不运行迁移，也不替 Python 创建业务表。
不纳入 runner 自建的五张表、session-console/chat_visits 独立文件，不改达梦。
不新增环境变量、CI job、版本握手或部署动作。

## 三种状态

| 状态 | 动作 |
|---|---|
| 无任何 metadata 管理的业务表 | create_all，stamp 当前目标 head |
| 有管理业务表，无 alembic_version | 冻结引导，stamp b3d6f9a2c514，upgrade head |
| 有 alembic_version | upgrade head |

正文“无 sessions 表即空库”会误判现有 users/daemon 等单表旧库样本，导致旧列不修；
因此按已确认最小修正，以管理业务表交集判旧库。旧名 chat_projects 也算业务表，任意外部 SQLite 表不算业务表，
Go 的五张自建表不参与 schema 对比。

冻结引导集中在 `_legacy_sqlite.py`，仅无版本旧库执行。它包含旧补列、数据回填、
四张表的历史重建和孤儿检查；今后的 schema 改动一律追加 Alembic revision。
同次 SQLite 修偏 revision 固定五张目标表定义，对齐四张重建表与模型的 PK、类型、
索引/约束，并移除 daemon_instances.key；正常 daemon 登记无需再写占位 key。

## 多进程与失败恢复

外层 prepare_once 指纹由库 realpath、ScriptDirectory 目标 head 与只读查询的实际 revision 组成，
新镜像目标变化后旧 ready 标记失效。owner 和等待超时后的 fallback 都先 private_file_lock（POSIX flock / Windows msvcrt）
`<db_path>.alembic.lock`，锁住状态判定、引导、stamp 与 upgrade 全段。

SQLite 外键在事务前关闭，busy_timeout=5000；显式 BEGIN IMMEDIATE。
Alembic 使用 config.attributes 传入同一个 SQLAlchemy 连接；env.py 在导入完整
host/server metadata 后执行准备 callback，再运行迁移，不切换连接、不提前提交。
引导、stamp、迁移和版本更新成功一起提交；任一错误回滚并抛出，store 不会构造。
最后恢复 foreign_keys=ON。命令行 Alembic SQLite 也使用同一事务方式。

外键关闭防止 batch DROP 父表级联删子表；事务回滚保护原库数据和表结构。
不引入备份状态机或失败后继续启动。PG 保持原 advisory lock 和 Alembic路径。

## 诊断与性能

upgrade 后 compare_metadata 仅在准备 owner 的锁内执行一次，差异只 warning，
不拒绝启动。正文“不在运行时检查”按更具体条目解释为不设置一致性启动门槛；
无漂移由测试承担，诊断不在请求热路径运行。

空库跳过历史 migration 链；已有版本库不再执行历史补列或整表 UPDATE。
目标 head 变化的同步保证在 Go 读取到精确 head 前不放行。

## 验证与未覆盖

- V1：完整 base→head SQLite upgrade 后 compare_metadata 必须为空。
- V2：当前旧代码生成库、早期结构样本；四张重建表及FK子表真实数据保留。
- V3：旧库去掉 key 后可正常登记两台 daemon。
- V4：真实双进程竞争与旧 ready 指纹失效；Go 不接受缺失/旧 revision。
- V5：真实文件库中途 DDL 注入失败后，schema/数据/version原样恢复，再启动成功。
- V6：PG 回归和迁移链兼容。
- V7：空库、存量库冷启动改动前后对照。

已确认取舍：先回填留存窗口内用量，再按 session/loop 保留 seq/id 最大的快照。
旧快照批注一并删除；外键暂关期间显式删除这些批注，不新增恢复副本。
其余数据冲突报错并回滚，不通过清理业务行完成迁移。

## 验收证据

| 编号 | 证据 |
|---|---|
| V1 | test_alembic_full_sqlite_chain_matches_models：空文件走完整链，compare_metadata=[] |
| V2 | current/old-rebuilds 两种真实文件；多快照同 seq 按 id 决胜，其他回路/会话/业务行保留；用量先回填 |
| V3 | test_daemon_store_handles_legacy_required_key_column：去 key 后登记两台机器 |
| V4 | process 测试实际启动两个 Python 进程，过期 head ready + 零等待 fallback；仅一次 bootstrap，双方等 head；Go 包测试 |
| V5 | bootstrap/upgrade 两阶段注入版本写入失败；四张重建表与批注、schema/version 全量快照相等，重试无漂移 |
| V6 | PR 既有 test-python-pg，交 CI 实跑 |
| V7 | main 900fa70df 对比本分支，5 次中位数：空库 25.13→119.61ms；已有库 5.76→77.88ms |

V7 同一解释器，计 SessionIndex/PayloadLogStore/DaemonStore 构造，已有库预建后
清进程内 engine 缓存再计时；不包含解释器导入、不占固定端口。额外耗时来自启动期
Alembic 与 compare_metadata，普通请求无新增 IO 或计算。
首次 WAL 设置也在迁移 flock 内，避免迁移后连接与另一个升级事务竞争 journal mode。
未验证：迁移时强杀/掉电、网络文件系统 flock、达梦、生产真实旧库全量分布。
不在本机跑全量 Python；只用串行定向 --store-durations 更新基线，不 clean 掉未运行项。

恢复旧库时，即使路径与目标 head 未变，实际 revision 仍使旧 ready 标记失效。
程序化 Alembic 不配置全局日志，保留应用 handlers；仅 CLI 使用 alembic.ini 日志配置。
CI 初轮 PG 通过，日志捕获四例失败已定位为 fileConfig 覆盖 handlers；
修复后 search/example/topic 与迁移相关 98 项定向通过，修复后的 CI 六个 Python 分片与 PG 重验均通过。

原生 Windows 使用已有 private_file_lock 的 msvcrt 分支，不引入新锁抽象或依赖；
本机双进程验证 POSIX 分支，原生 Windows 实机未验证。
