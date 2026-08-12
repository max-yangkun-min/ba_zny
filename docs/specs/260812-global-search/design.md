# 技术设计

## 1. 设计结论

第一版采用 **会话级对话搜索投影 + 文件名投影 + 普通关系数据库子串查询**。

```text
JSONL / workspace 文件（事实来源）
        ↓ 按会话重建
session_search_documents / session_search_files（派生投影）
        ↓ user_id + LIKE
GET /api/search
        ↓ BladeClient
SessionSearchDialog
```

不使用 FTS5、`pg_trgm`、`tsvector`、外部搜索服务、文件正文解析、持久任务表或逐消息索引。该方案基于用户规模不超过 1000、同时使用不超过 100，以及 prod212 最大用户普通 `LIKE` 查询 P95 约 3.2 ms 的验证结果。

## 2. 已验证事实

2026-08-12 在 prod212 只读采样：

| 项目 | 结果 |
|---|---:|
| 会话数 | 2006 |
| 有会话用户数 | 126 |
| 最大单用户会话数 | 206 |
| JSONL 总量 | 约 607 MB |
| 旧搜索最坏无命中 | 约 0.36 秒 |
| 最大用户聚合可见正文 | 约 1.85 MB |
| 最大用户临时普通搜索表 | 约 1.99 MB |
| 普通 `LIKE` 常见中文词 P95 | 约 2.1–3.2 ms |
| 普通 `LIKE` 无命中 P95 | 约 1.45 ms |

普通表测试按 `user_id` 过滤，把有效用户/智能体文字按会话聚合为一行，重复查询 100 次。该结果只证明当前 SQLite 热缓存量级无需全文索引；实现仍需在 SQLite 和 PostgreSQL 测试中验证正确性和数量级。

## 3. 范围

### 纳入

- 当前用户拥有的普通会话和 Solution 会话；
- 会话标题；
- 当前有效分支中的用户和智能体可见消息；
- 服务端本地可访问、非 Agent Board、非 daemon 工作区中的文件名和相对路径；
- 内置桌面 Web；
- 对话结果打开正确会话路由；
- 文件结果打开既有预览。

### 排除

- 文件正文；
- Agent Board 项目和任务会话；
- daemon 远端文件；
- 分享 viewer 内容；
- 精确消息定位；
- 移动端、agent-react、浏览器扩展搜索 UI。

## 4. 数据模型

在 `host/src/blade_agent/host/db_models.py` 增加两个可移植模型。

### 4.1 会话搜索投影

```sql
CREATE TABLE session_search_documents (
    session_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    body TEXT NOT NULL,
    history_signature TEXT NOT NULL DEFAULT '',
    indexed_at TEXT NOT NULL,
    FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX ix_session_search_documents_user
ON session_search_documents(user_id);
```

标题不复制到该表，查询时 join `sessions.intent`。这样标题重命名立即生效，不需要额外索引任务。

`body` 是当前有效分支可见消息的聚合文本：

- 只取 `kind == "message"`；
- 只取 `role in {"user", "assistant"}`；
- 使用 `_extract_text()` 提取文本；
- 跳过空文本和 `__FILE__:` 外置引用；
- 每条消息最多 20,000 字符；
- 每会话最多 2,000,000 字符；
- 不保存 `turn_id`，第一版结果以会话为单位。

`history_signature` 保存 JSONL 源文件的 `st_size:st_mtime_ns`。启动补建直接对比源文件状态，避免 DB 预留序号块掩盖同一块内崩溃后的漏索引。

### 4.2 文件名投影

```sql
CREATE TABLE session_search_files (
    session_id TEXT NOT NULL,
    path TEXT NOT NULL,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(session_id, path),
    FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX ix_session_search_files_user
ON session_search_files(user_id);
```

每次按会话重建时，在一个事务中删除旧行并插入当前文件清单。文件最多 5000 个，超过后截断并记录 warning。

### 4.3 SQLite 与 PostgreSQL

- SQLite：由现有 `Base.metadata.create_all()` 创建表。
- PostgreSQL：通过 Alembic 创建同样的普通表和索引。
- 不新增方言专属列、extension、generated column 或全文索引。
- PG 模式继续遵守不创建、不读取 `.sessions.db` 的不变量。

## 5. SearchIndexService

新增 `host/src/blade_agent/host/sessions/search_index.py`，职责保持集中：

```python
class SessionSearchIndex:
    def rebuild_session(self, session_id: str) -> None: ...
    def rebuild_conversation(self, session_id: str) -> None: ...
    def rebuild_files(self, session_id: str) -> None: ...
    def delete_session(self, session_id: str) -> None: ...
    def search(self, *, user_id: str, q: str, limit: int) -> SearchResult: ...
    def stale_session_ids(self, *, limit: int | None = None) -> list[str]: ...
```

### 5.1 对话重建

1. 从 `SessionIndex` 读取 session；不存在则删除投影。
2. 读取 `JsonlHistoryStore.entries()`，只使用当前有效分支。
3. 聚合可见用户/智能体消息。
4. 事务 upsert `session_search_documents`。
5. 失败只抛给后台 worker 记录，不影响事实来源。

不在每次消息 append 时逐条写索引，而是在聊天终态、rewind/checkout/import 等边界按会话整体重建。

### 5.2 文件名重建

文件范围来自 `SessionManager.sandbox_workspace_for_session(session_id)`，但先做范围门禁：

- session 必须有 owner；
- 不得属于 Agent Board project；
- runtime binding 不得为 daemon；
- workspace 必须存在且是普通目录；
- 不跟随 symlink。

复用 `host.workspace.file_watcher` 中统一的排除规则，抽出共享 `iter_visible_files()` helper，供 watcher snapshot 和搜索文件清单共同使用，避免两套目录边界漂移。

排除：

```text
.git .blade .agent .agents .cache
node_modules .venv venv dist build coverage __pycache__
以及现有 PRUNE_DIRS/HIDDEN_DIRS/SKIP_FILE_PATTERNS
```

`.ui` 是平台 UI 文件，不进入全局文件搜索。

### 5.3 查询

新增 host 查询方法，数据库层同时应用 `user_id` 和关键词：

- 会话标题：`lower(sessions.intent) LIKE pattern`；
- 会话正文：`lower(session_search_documents.body) LIKE pattern`；
- 文件名/路径：`lower(name/path) LIKE pattern`。

关键词：

- trim 后 2–200 字符；
- 使用现有 LIKE 转义 helper；
- 参数化查询；
- 英文大小写不敏感；
- 中文连续子串自然匹配。

排序：

1. 会话标题或文件名命中；
2. 对话正文或文件路径命中；
3. `updated_at DESC`；
4. 稳定 ID/path 排序。

每个会话最多一条 conversation result；文件可以多条，但总结果最多 100。查询额外取 `limit + 1` 判断 `truncated`，不计算昂贵 total，不分页。

### 5.4 snippet

- 标题命中使用现有 `make_snippet(intent, q)`；
- 正文命中使用会话聚合 body 生成一条片段；
- 文件结果不读取正文，展示相对路径；
- 服务端返回纯文本，不返回 HTML。

## 6. 后台更新

新增 `server/src/blade_agent/server/search_index_runtime.py`，维护一个进程内按 session 去重的异步队列：

```python
class SearchIndexRuntime:
    async def start() -> None: ...
    async def stop() -> None: ...
    def request(session_id: str, *, conversation: bool, files: bool) -> None: ...
```

- 同一 session 多次 request 合并 flags；
- 单 worker 使用 `asyncio.to_thread()` 执行文件/数据库工作；
- runtime 按用户追踪 pending/active session，支持 `indexing_for_user(user_id)`；
- 多实例下 request 和启动补建使用当前服务路由门禁；
- 单个 session 失败记录 warning，继续其他任务；
- 退出时取消 worker；
- 不持久化任务，因为索引可从事实来源恢复。

### 6.1 启动补建

lifespan 启动 runtime 后，把以下会话排队：

- 对话投影缺失或 JSONL 源文件状态签名发生变化；
- 文件投影缺失的本地非 Agent Board、非 daemon 会话。

按最近更新时间优先，启动只做轻量 SQL 列表，不同步解析 JSONL 或扫描文件。

多实例模式下，启动补建和 runtime request 只处理 `session_service_routes` 路由到当前服务（或尚未绑定）的会话，避免其他实例从错误的本地路径读取 JSONL 或创建空工作区。

API 返回 `indexing: true` 的条件：当前认证用户仍有 pending/active 会话任务或数据库中落后的 owned session。前端仅显示简单提示，不显示百分比；其他用户的后台补建不应让当前用户一直看到提示。

### 6.2 更新入口

- `SocketBridge` 收到 `chat:end`：排队 conversation + files。
- `WorkspaceWatcherRegistry._emit_workspace_files_changed`：排队 files。
- 标题 PATCH：无需排队，查询 join sessions。
- rewind / checkout / branch switch：成功后排队 conversation；涉及文件恢复时同时排队 files。
- 会话导入：成功后排队 conversation + files。
- 会话删除：FK cascade 删除投影；额外 best-effort delete 兼容 SQLite 老库。

文件 REST API 不逐入口增加第二套索引更新逻辑：这些操作发生在已订阅会话时会被 watcher 捕获；无人订阅的历史文件清单由下一次聊天终态或启动补建刷新。这样以“会话工作区文件清单”这一领域概念收敛，而不是维护每个文件操作入口。

## 7. REST API

新增 `server/src/blade_agent/server/routes/search.py`：

```http
GET /api/search?q=项目&limit=100
```

参数：

- `q`: 2–200 字符；
- `limit`: 1–100，默认 50。

响应：

```json
{
  "items": [
    {
      "type": "conversation",
      "session": { "...SessionInfo": "..." },
      "snippet": "……项目分析……",
      "matched": "title"
    },
    {
      "type": "file",
      "session": { "...SessionInfo": "..." },
      "path": "输出文件/项目报告.docx",
      "name": "项目报告.docx",
      "snippet": "输出文件/项目报告.docx",
      "matched": "name"
    }
  ],
  "truncated": false,
  "indexing": false
}
```

服务端返回前批量确认 session 仍属于当前用户。Agent Board 会话和 daemon 文件在索引写入阶段已排除，查询再次按 session owner 和来源约束过滤。

旧 `/api/sessions?q=` 保持兼容，不删除、不改变现有消费者。

## 8. SDK 与 Web

### 8.1 agent-client

在 `SessionsResource` 增加：

```typescript
searchOwnedContent(params: {
  q: string
  limit?: number
}): Promise<GlobalSearchResult>
```

以及最小联合类型。内置 Web 必须通过 `BladeClient` 调用。第一版不新建 `SearchResource`，不增加 agent-react 搜索组件。

### 8.2 SessionSearchDialog

复用现有弹窗外壳：

- 自动聚焦、Escape、遮罩关闭；
- `useDeferredValue`；
- loading/error/empty 状态；
- `HighlightedText`。

替换结果区：

- 输入为空不调用新 API；
- 分“对话”和“文件”两个区域，不增加筛选 tab；
- 对话点击 `getSessionRoute(session)`；
- 文件点击时先导航到 `getSessionRoute(session)`，并通过 URL `?file=...` 让目标会话加载后调用既有 `openSessionFileInPreview`；
- 打开失败使用 sonner 提示“文件已移动或暂时无法打开”；
- `truncated` 时提示输入更具体的关键词；
- `indexing` 时提示较早内容仍在整理。

第一版只改桌面 `UnifiedSidebar` 使用的入口。移动端 drawer 和 browser extension 不增加入口。

## 9. 权限和安全

- `user_id` 只来自认证上下文和 session owner；
- 数据库查询必须包含 user filter；
- 不索引分享 viewer 内容；
- 不索引隐藏文件、密钥目录、平台状态目录；
- 跳过 symlink；
- 文件结果打开前仍走现有 session file API 鉴权；
- snippet 是纯文本；
- 查询长度、结果数、消息长度、会话正文和文件数均有硬上限。

## 10. 测试策略

### host

- 当前分支只聚合 user/assistant 普通消息；
- system、tool、hidden reminder、`__FILE__:` 不进入 body；
- rewind/checkout 后整体重建得到正确结果；
- 标题、正文、文件名、路径中英文子串；
- 用户隔离；
- Agent Board/daemon 文件排除；
- 隐藏目录、symlink、5000 文件上限；
- 会话删除 cascade；
- SQLite 和 PostgreSQL 同一搜索语义。

### server

- `/api/search` 鉴权、参数边界、limit/truncated/indexing；
- chat:end、workspace change、rewind/import/delete 的排队行为；
- runtime 去重、失败继续、停止；
- 启动不阻塞，PG 模式不创建 `.sessions.db`。

### agent-client / web

- API 请求和联合类型；
- 空输入不请求；
- 对话/文件分组；
- 普通和 Solution 路由；
- 文件 URL 打开预览和失败提示；
- truncated/indexing 提示；
- browser extension 构建不受 `src/agent` 改动影响。

### 性能

- 2500 会话、最大用户 1000 会话 fixture；
- SQLite 和 PG 常见命中/无命中 P95 数量级；
- 10 个并发搜索不显著阻塞聊天数据库事务；
- 只有达到 requirements 中阈值才另开全文索引设计。

## 11. 变更文件预估

预计 12–16 个文件，跨 host、server、agent-client、web 四个模块：

- 2 个 ORM 模型 + 1 个 Alembic revision；
- 1 个 host 搜索模块；
- 1 个 server runtime + 1 个 route；
- 少量生命周期和事件接线；
- 1 个 SDK resource 修改；
- 1 个 Web dialog 修改和文件 URL 打开接线；
- 对应测试。

不新增服务、环境变量、外部依赖和 PG extension。
