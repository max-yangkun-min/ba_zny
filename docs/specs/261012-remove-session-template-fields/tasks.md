# 实施与验收

关联 #3490；基线 main 2775b2d3c。

- [x] 新增一次性迁移并验证未版本化 SQLite、已迁移旧库、新库、事务回滚及 PG schema；历史 revision 不改写。
- [x] 移除 Python/Go 运行、创建/读写/筛选及导入导出中的模板机制；标准 Solution 路径保持。
- [x] 移除两个 SDK 和 Web/扩展消费者的旧字段，更新 API 产物及失效测试/文档。
- [ ] 相关验证、issue 证据、非 draft PR 与当前 head 复审闭环。
