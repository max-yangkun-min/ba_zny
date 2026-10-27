# LLM observation 写入收归 Go

关联 #3994；Related to #2201、#3237。

1. runner 的完成 observation 直接由 Go 接收，Python 收尾模型也提交至同一 Go 写者，不再经 Python 完整解析 runner 正文或创建 Python 存储队列。
2. 保留每 session/loop 最新快照、每 attempt 调用指标、正文外置、注解失效、usage 和公开读取协议；不改变 schema，不新增环境变量。
3. 删除和清理必须与所有写者协调。删除失败保留原数据；成功删除后迟到写不得重建快照、指标或正文。保留删除的排空、取消和失败恢复；不把 Python 进程内永久禁写状态迁到共享 Go。
4. 日志故障不得使模型调用失败；500ms runner 尽力提交和不重试保持。不得静默截断正文或新增未经测量的容量/丢弃政策。
5. 验证 SQLite、独立 PostgreSQL schema、Go 接收/Python读取和收尾写入，以及有界大正文/慢存储/删除组合。
