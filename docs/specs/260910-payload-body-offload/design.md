# LLM 请求正文移出主库

一个只服务内部调试页 `/debug/:sessionId` 的功能，把生产主库的 WAL 顶到追不上 checkpoint，
最后连会话索引都读不出来。本切片让它不再写主库。

历史数据不做兼容迁移，由运维用 `scripts/cleanup_llm_payloads.py` 自行清理（已同步删正文文件）。

## 1. 问题

### 1.1 写侧是二次放大

`llm_payloads` 上有唯一约束 `uq_payloads_session_loop (session_id, loop_name)`，所以**一个
(session, loop) 只有一行**。`_upsert_completed` 每次 LLM 调用都 `INSERT ... ON CONFLICT DO
UPDATE`，`set_` 里带着：

```python
request_body_json=json.dumps(record.request_body, ensure_ascii=False)
```

`request_body` 是发给模型的**完整请求体**，也就是那一刻的全量消息历史。于是第 N 轮重写
O(N) 字节，单会话累计 **O(N²)**。这行大 TEXT 存在 SQLite 的 overflow page 链上，UPDATE 会把
整条链重写一遍。

### 1.2 它和会话索引共用一份 WAL

`sessions` 和 `llm_payloads` 是 `host/db_models.py` 里同一个 `Base` 上的两张表，
`db.py:128` 是全仓唯一的生产 `create_engine`，地址由单一的 `resolve_database_url()` 决定。
SQLite 部署下就是一个 `.sessions.db` 文件、一份 WAL、一套 checkpoint。

现场表现：WAL 涨到三万多帧且仍在以约 300KB/s 变长，主库文件停止更新，checkpoint 只推进
974 帧。`sessions` 自己在 WAL 里只占 37 帧（0.1%）——它不是被写坏的，是被淹的。Go 网关的
`SELECT user_id, shared FROM sessions` 开始快速确定性失败（6–38ms，排除锁等待），而
`ba/internal/db/db.go:84` 的 `SetMaxOpenConns(1)` 让这条连接一坏，**所有** Go 路由同时挂；
uvicorn 侧是多连接池，同期正常。

### 1.3 读侧也在放大

`list_payloads` 为了算 `message_count` 和 `tools_count` 两个整数，把**每一行的完整请求体
SELECT 出来再 JSON 解析一遍**（原 `_payload_summary` 从 `row[5]` 现算）。打开一次调试列表就
把整个会话的所有历史请求体拖进内存。

## 2. 改动

### 2.1 正文落文件

新增 `host/sessions/_payload_bodies.py`，按 `<workspace>/.payloads/<session_id>/<payload_id>.json`
存取。写入是同目录 `mkstemp` + `os.replace`，读侧不会看到半截 JSON。

`llm_payloads` 每轮进库的只剩几百字节元数据。O(N²) 字节仍要落盘，但落的是一次文件覆盖写：
**不进 WAL、不参与 checkpoint、不阻塞任何 SQLite 读**。PG 部署同样受益，不再每轮重写 TOAST。

### 2.2 为什么不放会话目录

会话目录会整个 bind mount 进沙盒（`sandbox.py:281` 的 `container_session_dir`），而请求体里有
完整的 system prompt 和工具定义。放在 workspace 根下的 `.payloads/`，和 `.sessions.db`、
`.plugin-mutations/` 同级，不落在任何挂载里。

路径拼接的两段都过 `_safe_segment`：分隔符、`..`、点开头和空值一律拒绝——一个能穿出
`.payloads` 的 id 会让 `purge_session` 删到别的目录。

### 2.3 计数入列

新增 `message_count` / `tools_count` 两个 INTEGER 列，写入时算一次。列表视图直接读列，
读侧放大一并消掉。回归 `test_list_reads_counts_from_columns_without_touching_bodies` 用
"删掉正文文件后列表仍给出正确计数"钉住这一点。

### 2.4 老数据

`request_body_json` 放宽为可空并停止写入，列保留。详情页在文件缺失时回落读这一列，
所以升级后历史记录仍能看，不会变成空白页——这是几行的成本，换掉一类"看起来像 bug"的
运维困惑。列表不回落：它本来就只要计数，老行的计数为 NULL，前端已按 `?` 显示
（`DebugLogPage.tsx:168`）。

放宽为可空在 SQLite 上不是 `ALTER COLUMN` 能做的：SQLite 不支持，而存量 SQLite 部署走
`create_all` + 启动补列、不跑 Alembic（`cacf876603f4` 只作用于 PG）。所以
`PayloadLogStore` 启动时探测到 `llm_payloads.request_body_json` 仍有 NOT NULL 残留就整表
重建；`payload_annotations` 有指向本表的 `ON DELETE CASCADE` 外键，重建在
`foreign_keys=OFF` 下进行，否则 DROP 旧表会连带删掉用户注解。回归见
`test_llm_payloads_request_body_not_null_relaxed`。

## 3. 契约没有变

Web 侧完全不用改：列表读 `message_count` / `tools_count`，详情读 `request_body.messages`，
字段名和形状一字未动，只是字节从哪儿来变了。这是个纯存储层改动。

## 4. 覆盖的出口

正文不在库里，删行删不掉它们。三个清理出口都已同步：

| 出口 | 位置 |
| --- | --- |
| 会话删除 | `sessions/index.py` 的 `delete`，commit 后 `purge_session` |
| store 自身的三个 purge | `_purge_session_sync` / `_purge_snapshots_sync` / `_purge_snapshots_if_stale_sync` |
| 运维清理脚本 | `scripts/cleanup_llm_payloads.py` 的 `_clean_bodies` |

另外 upsert 换 id 时旧正文文件不再有行指向它，写入路径顺手删掉。

## 5. 已知边界

- **O(N²) 字节仍然存在**，只是不再进 WAL。彻底消除需要改成只存增量，那会改变
  "每个 loop 保留最新一次完整请求"的调试语义，本切片不做。
- **多实例 + 共享 PG 部署下，正文只在写入它的那台机器上。** 与会话历史
  （`workspace/<id>/.blade/history/session.jsonl`）是同一个假设，没有引入新的部署约束。
- 本切片不改 `SetMaxOpenConns(1)`，也不查 checkpoint 为什么停在 974 帧——后者是独立问题
  （长读事务钉住快照，或主库写失败），需要现场只读诊断。
- `ba/internal/auth/middleware.go:111` 把 SQLite 错误整个吞掉、只写死 `"Internal Server
  Error"`，导致这类事故只能靠推断定性。建议单独补错误日志，不在本 PR 范围。

## 6. 验证

新增 `tests/test_payload_body_offload.py`（11 例）：正文不进库且落在文件、文件在会话目录之外、
列表不碰正文、详情读文件、老行回落、正文缺失退化成空而不抛、换 id 删旧文件、purge 删目录、
路径穿越被拒、原子写不留临时文件。

本地回归（`BLADE_SERVICE_OS_URL=""`，见下）：`test_payload_body_offload` /
`test_payload_log_store` / `test_payload_log_routes` / `test_llm_payload_snapshots` /
`test_pg_portability` / `test_server_db_legacy_repair` / `test_session_event_payload_solution` /
`test_host_sessions` / `test_session_index_pin` 共 141 例通过。

> 开发机 `.env` 配了 `BLADE_OS_PATH` 但服务不可达时，任何创建会话的用例都会以
> `UserHomeUnavailableError` 失败（`_engine_runtime.py:188`），与本改动无关。跑这些用例前
> 置 `BLADE_SERVICE_OS_URL=""`。

## 7. 本 PR 不做什么

不改 `uq_payloads_session_loop` 的语义；不改存增量；不动 `SetMaxOpenConns(1)`；不补 Go 中间件
的错误日志；不做历史数据迁移；不调 `wal_autocheckpoint`；不改任何 REST/Web 契约。
