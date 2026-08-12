# 对抗性审查

## 审查背景

2026-08-12 启动 3 个独立子智能体，只读检查需求、设计和相关源码：

1. **架构简化审查**：重点判断逐消息索引、文件正文、worker、对账、cursor、精确消息跳转和双全文机制是否过度工程。
2. **数据库与性能审查**：重点判断 SQLite/PG/DM8 可移植性、正文副本、全文索引容量和 PG 多实例文件可见性。
3. **产品范围审查**：重点判断“产物”的真实领域边界，以及普通会话、Solution、Agent Board、daemon、移动端、SDK、浏览器扩展的维护成本。

统一约束：总用户不超过 1000，同时使用平台不超过 100；优先简洁性和最低实现、部署、运维成本。

## 一致结论

三份审查均认为：**当前设计第一版范围过大，应大幅简化。**

一致建议延期：

- PDF、Word、Excel、PowerPoint 等文件正文搜索；
- 逐消息独立索引和同会话多条消息结果；
- 精确跳到 `turn_id` 及高亮；
- 不透明 cursor / HMAC 分页；
- SQLite FTS5 + PG `tsvector` + `pg_trgm` 的双/三重全文机制；
- 操作型持久任务队列；
- 逐文件精确变更同步和常驻低频全量对账；
- Agent Board 项目文件、daemon 远端文件、移动端搜索入口和 SDK UI。

三份审查均认为第一版的主要用户价值可以由以下范围覆盖：

1. 搜索当前用户拥有的会话标题；
2. 搜索用户与智能体的可见对话文字；
3. 搜索纳入范围的工作区文件名和相对路径；
4. 对话结果打开会话；
5. 文件结果直接打开既有文件预览；
6. 索引是可重建派生数据，不改变 JSONL 和原始文件的事实来源地位。

## 关键源码事实

### 1. 现有会话搜索有限，但已严格有界

- `host/src/blade_agent/host/sessions/_session_search.py:30`：内容扫描候选最多 200 个会话。
- `host/src/blade_agent/host/sessions/_session_search.py:36`：每会话最多读取 2 MB。
- `host/src/blade_agent/host/sessions/_session_search.py:252`：搜索结果仍以会话为单位。

因此真正缺口是“较早会话可能漏掉”，不必直接推出逐消息搜索基础设施。

### 2. JSONL 已有复杂历史语义

- `host/src/blade_agent/host/sessions/history.py:151`：JSONL 加载和分支状态重建。
- `host/src/blade_agent/host/sessions/history.py:413`：rewind / truncate 会改变有效历史。
- `host/src/blade_agent/host/sessions/history.py:706`：大工具结果会外置为文件引用。

逐消息索引会把分支、rewind、compaction、工具外置结果和可见性语义全部带入搜索。按会话整体重建更简单可靠。

### 3. “Artifact”不是稳定领域对象

- `host/src/blade_agent/host/tool_host/file_ops.py:1040`：`artifact:created` 只是特定文件工具写入后的事件。
- `web/apps/web/src/agent/stores/ui-store.ts:122`：前端 `artifacts` 是当前预览标签状态。
- `host/src/blade_agent/host/_engine_helpers.py:399`：`final_artifacts` 是模型申报的有限成果列表。

搜索中的“文件成果”技术上应定义为满足范围规则的 workspace 文件，而不是新建 Artifact 领域表。

### 4. 现有 watcher 不能保证全量文件索引

- `server/src/blade_agent/server/workspace_watchers.py:37`：只有会话被订阅时才启动 watcher。
- `server/src/blade_agent/server/workspace_watchers.py:75`：最后一个订阅者离开后停止。
- `server/src/blade_agent/server/workspace_watchers.py:100`：事件只有 `session_id`，没有变化路径。
- `host/src/blade_agent/host/workspace/file_watcher.py:117`：变化检测需要重扫目录快照。

所以文件正文索引会迫使项目建设完整 reconcile 系统。第一版只维护会话级文件名清单，可以在变化时整体重建，不必做逐文件操作日志。

### 5. PG 专属搜索 DDL 与现有可移植性原则冲突

- `host/src/blade_agent/host/db.py:64`：非 SQLite、非 PostgreSQL 方言（例如 DM8）仍被保留。
- `host/src/blade_agent/host/db_models.py:1`：共享 ORM 模型只使用可移植列类型。
- `docs/specs/260710-host-pg-migration/00-总体计划.md:26`：明确禁止 PG 专属列类型，要求信创/DM8 可移植。
- `host/src/blade_agent/host/db.py:226`：非 SQLite 首次初始化同步执行 Alembic；extension 权限失败可能阻断整个服务启动。

因此第一版不应强制 `pg_trgm`、`tsvector`、generated column 和 GIN。

### 6. PG 多实例的核心问题是源文件可见性

PG 中索引和任务可共享，但 JSONL 和 workspace 仍在文件系统：

- `docs/specs/260710-host-pg-migration/00-总体计划.md:72`：聊天正文和工作区文件明确不迁数据库。
- `host/src/blade_agent/host/sessions/manager.py:394`：工作区需要按当前 runtime/host 做路径映射。
- daemon 文件 API 需要远端 RPC，不能假定本地 `Path` 可读。

第一版若不做 PG 多实例文件任务归属协议，就不应承诺 Agent Board/daemon/任意远端文件正文的完整索引。

### 7. 现有前端外壳可复用

- `web/apps/web/src/components/session/SessionSearchDialog.tsx:21`：弹窗、聚焦、Escape、延迟输入可直接保留。
- `web/apps/web/src/components/session/SessionSearchDialog.tsx:41`：当前数据源仍是会话列表 API。
- `web/apps/web/src/components/session/SessionSearchDialog.tsx:137`：当前点击只进入会话。

外壳约 60% 可复用；查询和结果区需要改成对话/文件联合结果，但不需要第一版同时增加 cursor、精确消息定位和移动端入口。

## 补充性能验证

在 prod212 最大会话用户（206 个会话）上建立临时普通 SQLite 表，把用户/智能体可见短文本按会话聚合为一行：

| 项目 | 结果 |
|---|---:|
| 会话行数 | 206 |
| 聚合正文 | 约 1.85 MB |
| 临时数据库 | 约 1.99 MB |
| 构建时间 | 0.337 秒 |
| 常见中文词查询 P95 | 约 2.1–3.2 ms |
| 无命中查询 P95 | 约 1.45 ms |

查询为按 `user_id` 过滤后的普通 `LOWER(title/body) LIKE '%q%'`，重复执行 100 次。该结果表明，在当前最大用户量级上，第一版没有必要引入 FTS5、`pg_trgm` 或 `tsvector`。

需要注意：这是 SQLite 热缓存下的单用户对话数据验证，不是 PG、多并发或文件正文验证。实现阶段仍应使用等量 fixture 测 SQLite 和 PG，并把升级全文索引的条件写成真实阈值，而不是第一版既定架构。

## 推荐 MVP

### 数据模型

#### `session_search_documents`

每个会话一行：

```text
session_id      PK
user_id
title
body            用户和智能体的可见短文本，按会话聚合
updated_at
history_signature
indexed_at
```

- JSONL 仍是事实来源。
- 不为每条消息建行。
- 单条消息和单会话正文均设硬上限。
- rewind、导入、删除等复杂变化统一按会话重建。

#### `session_search_files`

每个纳入范围文件一行：

```text
session_id
user_id
path
name
updated_at
PRIMARY KEY(session_id, path)
```

- 第一版只保存文件名和相对路径，不保存正文。
- 排除隐藏、平台、依赖、缓存和构建目录。
- 跳过 symlink。
- 限制每会话最大文件数。

### 查询

- SQLite、PG 和其他关系数据库都使用普通可移植 SQL。
- 查询先按认证用户 `user_id` 过滤，再做大小写不敏感子串匹配。
- 标题/文件名命中优先，其余按更新时间倒序。
- 最多返回 100 条；超出提示用户缩小关键词。
- 第一版不做 cursor 和无限翻页。

### 更新

- 新消息稳定写入历史后：整会话重建对话索引。
- rewind、导入：整会话重建。
- 删除会话：删除该会话索引。
- 文件 API 成功或 `workspace:files_changed`：标记/触发该会话文件名清单整体重建。
- 智能体一次运行结束时重建文件名清单，覆盖 Bash、LibreOffice 等绕过 REST 的主要写入路径。
- 第一版使用进程内去重队列；索引丢失或失败可由启动补建恢复，不上操作型持久任务表。
- 启动时只处理缺失或 JSONL 源文件状态签名变化的会话；文件名索引可按最近活跃会话优先补建。

### 产品范围

纳入：

- 当前用户拥有的普通会话；
- 当前用户拥有的 Solution 会话；
- 对话标题和可见正文；
- 服务端本地可访问会话 workspace 的文件名/路径；
- 内置桌面 Web；
- 对话结果打开正确路由；
- 文件结果打开既有预览，失败时显示明确提示。

延期：

- 文件正文；
- 精确消息跳转；
- Agent Board 项目搜索；
- daemon 远端文件；
- 移动端搜索入口；
- `agent-react` 搜索 UI；
- browser extension 搜索 UI；
- 筛选 tab；
- cursor；
- 复杂相关性；
- 全文索引。

根据仓库规则，内置 Web 的 API 调用仍必须通过 `BladeClient`。可以在 `SessionsResource` 中增加最小搜索方法和联合结果类型，不必第一版新增完整 `SearchResource` 或 SDK UI。

## 全文索引升级阈值

满足任一条件后，再独立评估 SQLite FTS5 或 PG `pg_trgm`：

- 普通查询 P95 连续超过 300 ms；
- 无命中查询 P95 超过 500 ms；
- 10 个并发搜索时 P95 超过 1 秒或显著影响聊天事务；
- P95 用户可搜索正文超过 100 MB；
- 最大用户正文超过 250 MB；
- P95 用户会话超过 1000 或文件数超过 5000；
- 全局派生正文超过 5 GB，普通查询造成明显数据库 CPU 压力。

即使达到阈值，也应：

1. SQLite 只评估 FTS5；
2. PG 优先只评估 `pg_trgm`；
3. 不默认同时增加 `tsvector`；
4. extension 缺失不得阻断主服务启动；
5. DM8/其他方言继续使用普通查询。

## 规模评估

### 原设计

预计：

- 20–35 个变更文件；
- 10–15 个新增或明显扩展模块；
- 文件正文解析、双全文索引、持久队列和多入口一致性会形成长期维护面。

### 推荐 MVP

预计：

- 8–12 个变更文件；
- 2–4 个新增模块；
- host、server、agent-client、web 四个模块；
- 无新部署服务、无新环境变量、无 PG extension。

## 最终审查意见

**退回当前 design.md 的全量第一版，实现前先按本审查结论重写 requirements、design 和 tasks。**

最需要删除的不是“数据库搜索副本”，而是围绕它一次性建设的文件正文抽取、双全文检索、操作型持久队列、精确消息定位和全入口覆盖。对于不超过 1000 用户、100 同时使用的规模，按用户过滤后的普通关系表子串查询已足够作为第一版，并且最符合本项目的离线、双数据库和低运维成本约束。
