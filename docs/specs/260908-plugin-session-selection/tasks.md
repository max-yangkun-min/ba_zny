# 实施与验证

- [x] sessions.plugin_selection 内部字段、SQLite 补列与 PostgreSQL Alembic 迁移。
- [x] 单插件原子选择修改，选择与准备分离，取消无文件操作。
- [x] BH 列表按需查询，后台对账排除插件，真实 Skill 首次准备。
- [x] 移除合成 MCP Skill，恢复 ZIP 普通执行位。
- [x] Web 选择器与 SDK 修改响应语义同步，安装事实仍只来自 BH 列表。
- [x] SQLite 双实例并发/重启/extra隔离、BH 慢响应/下载晚到/失败重试、取消/删除、执行位回归。
- [x] Python 相关回归、迁移 SQL、native 编译、完整前端 typecheck 与公共 API 检查。
- [ ] 本地 Codex 5.6 high 终审、线上 review/CI 与合并。

MCP 发现/执行、提示词 diff 与 MCP Apps 由 #2274/#2275/#2276 等后续 PR 完成，本切片不提前关闭父 issue。
