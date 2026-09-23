# 会话搜索沿用 Solution 筛选

关联 Issue：#906。

`GET /api/sessions` 在不带 `q` 时已经用 `SolutionManifestIdFilter` 筛选 `solution_id`；带 `q` 时原实现丢弃该参数，搜索会混入其他 Solution 的会话。搜索仍使用同一个查询参数及相同的 manifest ID 语义。

将现有筛选对象传入两阶段搜索：标题命中的查询和计数，以及历史内容扫描的候选查询。筛选在 SQL 候选阶段完成，避免先扫描无关会话再过滤，同时保证 `total`、分页和 `content_match_truncated` 都只针对当前 Solution。未传 `solution_id` 时保持原行为；`q` 与 `solution_registry_id` 的现有互斥规则不变。

验收：同一用户的两个 Solution 都有标题及内容命中时，`q + solution_id` 只返回指定 Solution 的会话，且 `total` 与结果一致。该路由是同步函数，新增条件进入已有数据库查询，不在 Python event loop 增加同步 IO。
