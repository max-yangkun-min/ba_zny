## 结果与边界

承接已合并 #3489，用户确认彻底退出会话模板机制及旧字段。所有新会话仅使用 Solution；旧 SQLite/PostgreSQL 数据库通过一次性升级整理身份并删除旧列，新库最终结构不含这些列。

## 代码设计

- 新增 Alembic revision，保持既有 revision 不变。先为没有结构化身份的普通/退役模板会话保存 builtin/general_chat 身份，保留已有 Solution 身份、有效旧 Solution ID 和角色，旧 skill_editor 模板映射到仍受支持的技能编辑 Solution，其身份和角色保留。再删除 sessions 的 template_id、primary_skill_id、bound_skill_id 及仅作为模板前身的 entry_type。
- SQLite 无版本旧库保留现有 bootstrap → 基线 stamp → Alembic upgrade 路径；bootstrap 不再补建退役列，新增迁移兼容旧列已不存在的输入。已有跨进程 schema 锁和 PG advisory lock 继续保证一次升级。
- 删除 TemplateId、templates 包及 legacy_resolver 的模板解析；CorruptedSessionError 移到 Solution 身份模块。移除创建/读写/列表筛选、Go REST、Socket.IO、导入导出和两套 SDK 的 template 参数与字段，内置 Web 使用标准 Solution 筛选。
- 不改变业务应用模板、提示词模板、Solution/角色、技能、计划、历史回放与 what-if 能力。不增加环境变量，不恢复旧 API 参数，不删除历史文件，不发版部署。

## 验收证据

1. 未版本化旧 SQLite、已持有迁移标记的旧库、全新库均升级到一致结构，不含四列；重启幂等，失败可回滚；普通及退役模板历史可读取，现有 Hub/快照身份和角色保留。
2. PostgreSQL 升级及 Alembic metadata 一致性通过；旧 migration 内容不改写。
3. Go/Python 列表、搜索、详情及导出返回一致的 Solution 身份；SDK/Web/扩展类型检查、API 生成报告、相关回归通过。
4. 运行代码没有 SessionTemplate/TemplateId/template_id 等退出字段；历史 migration 和升级测试中的旧数据声明是必要例外。

本期一个完整 PR，按迁移、运行链路、消费者退出组织提交，合并后关闭本 issue。Related to #673：移除该 issue 所述 legacy scope 后核实其是否已失效，不恢复旧 scope。

## 性能与数据保证

迁移使用现有 SQLite 事务/文件锁及 PostgreSQL advisory lock，由 schema 升级单点执行。只补没有结构化身份且属于普通/退役模板的缺口；持有结构化身份及有效旧 Solution ID 的行不重写。采用原生 DROP COLUMN，不重建 sessions 表，保留入站外键、索引和会话行。删除运行期模板归一化后，创建/查询/消息路径没有新增 IO、网络或串行等待。

## 已完成证据

- 旧 SQLite 两条升级入口、新库、失败回滚和重启幂等测试通过；旧 skill_editor 映射到标准技能编辑 Solution，Hub/快照角色保留。
- 独立 PostgreSQL 16 测试库：35 passed，含真实旧列降级/升级与当前 metadata 一致性。
- Go 会话查询与 server 测试通过；Web/SDK/扩展 workspace typecheck、2538 passed / 23 skipped、生产构建及 API 报告校验通过。
- Python 默认 collection 7323 项：串行全量 6947 passed / 372 skipped，旧 default 别名断言更新后 Solution 引用专项 9 passed，累计 6948 passed / 372 skipped。剩余 3 个已知 macOS 宿主失败由 #3485 / #3283 跟踪，相关代码/测试未修改。六分片并集无遗漏/重复，另保留 1 条独立串行测试。
- 当前 head 的 Linux 全量和 Codex 终审由新 PR 继续验证。
