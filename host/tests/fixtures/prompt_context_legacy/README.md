# Prompt / Context 迁移前会话

这是任务 10 的只读发版门禁数据。`.sessions.db` 由 `legacy-index.sql` 生成，保持 Prompt / Context 重构前的完整 Session 索引字段与旧 Solution 身份；`histories/` 下各会话 JSONL 不含 `kind: context`。

为避免 `.blade/**` 被仓库 ignore，冻结原件按 `histories/`、`setups/`、`solutions/`、`workspaces/` 平铺保存。测试把整个目录复制到 `tmp_path`，再物化成真实 SessionManager 布局；禁止直接修改本目录中的 DB、JSONL 或快照。
