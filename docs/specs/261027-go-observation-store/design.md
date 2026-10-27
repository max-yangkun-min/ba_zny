# 设计

## 所有权

Go host/payloads 持有 observation 队列、快照/指标写入和排空/清理。Go 内部服务使用既有 service-key 路由，runner 使用 Go 网关地址直接上报。Python PayloadLogStore 保留同步公开读、统计和注解 CRUD；异步写/排空/清理通过注入的服务 transport 请求 Go，host 不反向依赖 server。

## 数据和时序

同会话的写入按接受顺序进入一个串行队列；接收返回后存储失败只告警。flush 只等待当前已接受的任务，不永久禁止重新写入。Go 关闭时统一排空，Python worker 的 aclose 不记录历史会话集合、不关闭共享写者。Python收尾模型在工作线程中序列化并以500ms尽力投递，日志故障不改变模型结果。

PG 快照写与 SessionIndex.delete 使用同一 pg_advisory_xact_lock(hashtextextended(session_id,0))；SQLite 使用固定连接 BEGIN IMMEDIATE。事务拿锁后重新确认会话存在，防止已删除的会话回写。删除前的旧 block/unblock 改为 flush：原 block 随 Python worker 退出消失，迁到长期存活的 Go 会造成永久禁写；当前删除事务及锁后复查已能保证写先于删除则被删除、删除先于写则被跳过，无需内存禁写状态。取消仍通过现有finish_delete shield和排空，失败后允许继续写。SessionIndex.delete 继续在自身同一事务删除日志及 session，不能先独立清日志破坏回滚。正文使用 server-private .payloads，不进入沙盒会话挂载；原子写新正文再清旧正文。

沿用 llm_payloads(session_id,loop_name) 覆盖且保留 seq，替换前清旧注解；llm_call_metrics 每 attempt 追加。现有读/导出/回放继续读取现有表及文件，正文不入主库。严格整数 usage 保持 unknown/null 与零的区别。

## 范围与风险

不迁移公开 debug 路由、注解 CRUD、统计读和 Alembic，不改模型协议、预算配置或部署。队列仍保留既有无界语义，#3237 的总量预算与持续过载策略继续开放；不能把换语言表述为已解决容量问题。正文和SQL无法跨资源原子提交，维持既有正文 best-effort 语义。

## 验证证据（2026-10-27）

- `go test -race ./ba/internal/host/payloads ./ba/internal/runner/serverapi ./ba/internal/server -count=1`：三个包通过。独立 PostgreSQL 容器的每个 Go 用例均创建/删除专属 schema，无业务库或共享 schema 清理。
- SQLite/PG 覆盖最新快照和逐调用指标、注解失效、正文外置、strict usage、pin/updated_at 复查、删除先于迟到写、写先于删除、失败删除回滚后继续写、取消 flush 等待者后继续记录。
- 有界慢存储诊断：16 个不同副本，每个正文 262198 bytes，SQL 事务先阻塞再释放。SQLite enqueue 约98ms、总排空约496ms；PG enqueue约100ms、总排空约585ms，均保留16条指标、1份完整最新正文。这是 store-only 本地诊断，不是 HTTP/模型吞吐或部署容量验收，也不建立内存上限。
- Python `--run-process` 定向组合69项通过：真实 runner 的 root/child/plan/compaction/retry/error/cancel 经 Go 写入后，现有 Python debug、注解、统计、媒体引用可消费；尾部模型上报等待和取消在500ms投递失败后返回，模型结果不受日志故障影响。
- Python PG 注解/清理消费1项通过：专属 observation_python_20261027 schema，现有 Alembic 链建表，Go写者/Python公开读及注解CRUD协作，已删除会话迟到投递明确404且不重建数据。
- 迁移的写者/进程交互测试显式标记 process 并在各模块导入 fixture；不改全局 collection/分片策略。`scripts/check_test_shards.py` 验证6388项在6分片和1个串行用例中无重漏；串行例单独通过。`.test_durations` 未手改。
- 受影响 Python ruff、Go build/vet 与 diff whitespace 检查通过。

未做真实外部模型、生产UI、Windows实机或部署容量验收，不发版、不部署。无界队列、全量正文累计写入量和聚合资源策略继续由 #3237 跟踪。
