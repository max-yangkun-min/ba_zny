# Runner 记忆索引按后端排空

完整解决 #3527。Go 已在一个事务中提交 canonical 记忆和待索引任务；Python daemon 排空队列时直接访问 `_add_to_mem0` / `_client`，导致没有 mem0 client 的 lexical 服务持续失败。

## 设计

记忆服务增加 `index_memory` 和 `delete_memory_index` 边界，只处理已存在记忆的外部索引，不插入或替换 canonical 行。队列排空调用这两个方法，不再访问后端私有实现。

- mem0：索引必须返回 ID，否则保留任务并报错；旧索引先 get 再 delete，使响应丢失或 SQL 提交失败后的清理重试可恢复。
- lexical：canonical SQL 行本身就是检索来源，索引返回 None，清理为空操作。保留空 mem0_id，不伪造向量 ID 或 client；成功删除任务即完成。
- 原有事务顺序不变：先提交新索引映射和旧索引清理任务，再清理旧索引。失败保留待办，重复排空不创建记忆。lexical 的队列删除失败会回滚，下次直接重试。
- 排空全部 SQL 与同步后端调用继续由 `run_sync_cancellation_safe` 在工作线程执行，取消时等待线程收尾，不增加 event loop 同步 IO。

覆盖 Go finalization 写入、Python daemon 排空、lexical 检索、mem0 替换和清理。普通 CRUD、REST、Socket.IO 不改接口；不改数据库 schema、队列 payload、daemon/sandbox 能力或配置，不处理既有的外部向量写入后 SQL 回滚导致的孤立向量窗口。

## 验证

真实 lexical 服务及文件数据库覆盖新增、替换、清理任务，故障注入真实 SQL commit 失败后重试，验证无 `_client`、任务清空、canonical 行不重复、检索成功。通过线程断言确认排空 SQL 不在 event loop 执行。

mem0 继续运行现有替换/清理故障矩阵，测试使用真实 MemoryService 索引和清理边界；新增空索引 ID 的回归验证，确保不会误清任务。SQLite 默认离线执行；PG 用例在配置已有测试数据库时执行。
