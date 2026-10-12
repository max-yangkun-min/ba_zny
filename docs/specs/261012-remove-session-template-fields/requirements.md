# 会话模板彻底退出

1. 当旧 SQLite/PG 数据库升级时，应在同一 schema 升级事务内整理遗留模板身份再删除旧列，保留会话与历史、现有 Solution 身份及角色。
2. 当新数据库创建或旧库重启时，最终 sessions 结构不包含 template_id、primary_skill_id、bound_skill_id、entry_type，不再补建或写入。
3. 当创建、读取、搜索、筛选、导出和回放会话时，应仅使用 Solution；公开 API/SDK 无会话模板参数或字段，旧创建参数明确拒绝。
4. 应保留普通聊天、Solution/角色、应用模板、技能、计划、文件工作区、流式/历史及回放/重跑的通用能力。
