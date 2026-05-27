# 技术设计：LLM Payload 业务日志 + 划词标注 + 导出

## 架构总览

```
┌─────────────────────────────────────────────────────────────────┐
│  ChatOrchestrator                                                │
│   └─ LLMClient (TracingLLMClient → PayloadLoggingLLMClient →    │
│                  OpenAICompatLLMClient)                          │
│                       │                                          │
│                       │ on complete():                           │
│                       │  - 从 extra_headers 提取 session_id      │
│                       │  - 把 messages/tools/model push 到队列   │
│                       ▼                                          │
│  PayloadLogStore (sqlite)  ◄── async worker per session         │
│    ├─ llm_payloads                                              │
│    └─ payload_annotations                                        │
│                       ▲                                          │
│                       │                                          │
│  PayloadCleanupTask (每小时跑一次)                              │
└─────────────────────────────────────────────────────────────────┘
                        ▲ REST
                        │
┌───────────────────────┴─────────────────────────────────────────┐
│  Server                                                          │
│   └─ /api/sessions/{id}/payloads (GET 列表 / 单条详情)           │
│   └─ /api/sessions/{id}/payloads/export (GET markdown)           │
│   └─ /api/payloads/{pid}/annotations (POST/GET/PATCH/DELETE)     │
└─────────────────────────────────────────────────────────────────┘
                        ▲ REST
                        │
┌───────────────────────┴─────────────────────────────────────────┐
│  Web (web/apps/web)                                              │
│   └─ DebugLogTab (新独立 tab，挂在会话详情页右侧)               │
│      ├─ PayloadList (折叠列表)                                  │
│      ├─ PayloadRenderer (markdown + 按 role 分块)                │
│      ├─ AnnotationPopover (划词标注)                            │
│      └─ ExportButton (调 export endpoint)                       │
└─────────────────────────────────────────────────────────────────┘
```

## 关键技术决策（D-01 ~ D-13）

详见 requirements.md「关键决策」章节。设计文档不重复，仅补充实现细节。

## 后端实现

### 1. 装饰器层 `PayloadLoggingLLMClient`

**新文件**：`host/src/blade_agent/host/llm/payload_log.py`

模仿 `core/tracing.py:TracingLLMClient` 模式。在 `complete()` 中：
- 从 `config.extra_headers` 读取 `X-Trace-Session-Id`（复用 `extract_trace_context`）
- 若 session_id 为空，直接透传到内层，不记录
- 否则：构造 `PayloadRecord(session_id, chat_run_id, model, messages, tools, started_at)`
- 调用 `PayloadLogStore.enqueue(record)`（**非阻塞**，背后是 asyncio.Queue 异步 worker）
- 等内层 `complete()` 完成后，构造 `PayloadResponseSummary(finish_reason, usage, content_len)`，再 `store.enqueue_response(record_id, summary, duration_ms)`
- 整个装饰器对失败 fail-open：任何 enqueue 异常被 swallow + log warn，绝不影响主链路

### 2. 存储层 `PayloadLogStore`

**新文件**：`host/src/blade_agent/host/sessions/payload_log_store.py`

复用 `SessionIndex` 的 sqlite 文件（同一个 db，但用独立连接 + 独立表）。**不复用 SessionIndex 类**，因为它是同步的，PayloadLogStore 全异步。

#### 表结构

```sql
CREATE TABLE IF NOT EXISTS llm_payloads (
    id TEXT PRIMARY KEY,                  -- ulid
    session_id TEXT NOT NULL,
    chat_run_id TEXT,
    seq INTEGER NOT NULL,                 -- session 内自增（启动时 SELECT MAX 初始化）
    model TEXT NOT NULL,
    request_body_json TEXT NOT NULL,      -- {messages, tools, ...}
    response_summary_json TEXT,           -- {finish_reason, usage, content_len} 调用完成后回填
    started_at TEXT NOT NULL,
    finished_at TEXT,
    duration_ms INTEGER,
    error TEXT
);
CREATE INDEX IF NOT EXISTS idx_payloads_session ON llm_payloads(session_id, seq);

CREATE TABLE IF NOT EXISTS payload_annotations (
    id TEXT PRIMARY KEY,
    payload_id TEXT NOT NULL REFERENCES llm_payloads(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    message_index INTEGER,                -- 该标注落在 payload.messages 数组的第几条；NULL 表示落在 tools 区
    anchor_text TEXT NOT NULL,            -- 用户选中的原始文本（用于回退匹配）
    anchor_offset INTEGER NOT NULL,       -- 在 message 内的字符 offset
    anchor_length INTEGER NOT NULL,
    comment TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_annotations_payload ON payload_annotations(payload_id);
CREATE INDEX IF NOT EXISTS idx_annotations_session ON payload_annotations(session_id);
```

#### 异步保序队列

```python
class PayloadLogStore:
    def __init__(self, db_path: Path):
        self._db_path = db_path
        self._queues: dict[str, asyncio.Queue] = {}
        self._workers: dict[str, asyncio.Task] = {}
        self._lock = asyncio.Lock()

    async def enqueue(self, record: PayloadRecord) -> None:
        async with self._lock:
            queue = self._queues.get(record.session_id)
            if queue is None:
                queue = asyncio.Queue()
                self._queues[record.session_id] = queue
                self._workers[record.session_id] = asyncio.create_task(
                    self._worker(record.session_id, queue)
                )
        await queue.put(("insert", record))

    async def enqueue_response(self, record_id: str, summary, duration_ms) -> None:
        # 通过同一个 session_id 的 queue 串行更新
        ...

    async def _worker(self, session_id: str, queue: asyncio.Queue) -> None:
        while True:
            op, payload = await queue.get()
            try:
                await asyncio.to_thread(self._apply, op, payload)
            except Exception as exc:
                logger.warning("payload log write failed: %s", exc)
            finally:
                queue.task_done()
```

**保序保证**：单 session 单 queue 单 worker，FIFO 串行消费。

**关闭时**：server shutdown 时 `await store.aclose()`，所有 queue 等待 `.join()`，确保未刷盘的记录尽量落盘（最多等 5s）。

### 3. session_id 注入

复用现有 `TracingLLMClient` 的 trace header 机制。`ChatOrchestrator` 已经通过 `build_trace_headers(session_id, chat_run_id, loop_name)` 注入到 `config.extra_headers`。我们的 `PayloadLoggingLLMClient` 套在 `TracingLLMClient` 内层（更靠近 OpenAICompatLLMClient），在 trace 提取之前读取 header（trace 装饰器会把 trace header 在 outbound 时 strip，因此装饰顺序必须：`TracingLLMClient → PayloadLoggingLLMClient → OpenAICompatLLMClient`）。

**装配点**：`host/src/blade_agent/host/engine.py`，在构造 LLMClient 链时插入。

### 4. 清理任务

**新文件**：`host/src/blade_agent/host/sessions/payload_cleanup.py`

```python
async def cleanup_loop(store: PayloadLogStore, index: SessionIndex, interval_s: int = 3600):
    while True:
        try:
            cutoff = datetime.utcnow() - timedelta(days=5)
            stale_session_ids = index.find_stale_unpinned(cutoff)  # 新方法
            for sid in stale_session_ids:
                await store.purge_session(sid)
        except Exception as exc:
            logger.warning("payload cleanup failed: %s", exc)
        await asyncio.sleep(interval_s)
```

**SessionIndex 扩展**：`host/src/blade_agent/host/sessions/index.py` 新增：

```python
def find_stale_unpinned(self, cutoff: datetime) -> list[str]:
    cur = self._conn.execute(
        "SELECT id FROM sessions WHERE is_pinned = 0 AND updated_at < ?",
        (cutoff.isoformat(),),
    )
    return [row[0] for row in cur.fetchall()]
```

**注**：使用现有 `updated_at` 字段作为"最后活跃"指标（每次 session 状态/intent/template 变更都会更新它）。

**启动**：`server/app.py:create_app()` 内，在 lifespan startup 时拉起 `asyncio.create_task(cleanup_loop(...))`，shutdown 时 cancel。

### 5. REST API

**新文件**：`server/src/blade_agent/server/routes/payload_logs.py`

```
GET    /api/sessions/{session_id}/payloads
       响应：[{id, seq, model, started_at, duration_ms, message_count, tools_count, finish_reason, annotation_count}, ...]

GET    /api/sessions/{session_id}/payloads/{payload_id}
       响应：完整 request_body_json + response_summary_json + annotations

GET    /api/sessions/{session_id}/payloads/export
       响应：text/markdown stream（按下面「Markdown 导出格式」拼接）

POST   /api/payloads/{payload_id}/annotations
       body: {message_index, anchor_text, anchor_offset, anchor_length, comment}
       响应：完整 annotation 对象

PATCH  /api/payloads/{payload_id}/annotations/{annotation_id}
       body: {comment}

DELETE /api/payloads/{payload_id}/annotations/{annotation_id}
```

权限：复用现有 auth 中间件，用户只能访问自己的 session（通过 SessionIndex.user_id 校验）。

### 6. Markdown 导出格式

```markdown
# Session {session_id} — LLM Payload 调试日志

- **创建时间**: 2026-05-27 10:00
- **会话标题**: ...
- **Payload 总数**: 12
- **标注总数**: 8

---

## Payload #1 — claude-sonnet-4-6

- **时间**: 2026-05-27 10:00:01
- **耗时**: 1234ms
- **finish_reason**: tool_calls
- **messages**: 5 条 / **tools**: 8 个

### system

```
You are Blade Agent...
```

> 📝 **[标注 #1]**: 这里 skill 描述太冗长，导致 LLM 优先级混乱

### user

```
帮我处理 ...
```

### assistant

(content)

`tool_call`: bash_run({...})

### tool [bash_run]

(tool result)

<details>
<summary>Tools schema (8)</summary>

```json
[...]
```

</details>

---

## Payload #2 — ...
```

**锚点匹配算法**（导出时执行）：
1. 按 `message_index` 定位到目标 message 块
2. 优先用 `anchor_offset` + `anchor_length` 精确截取，校验是否等于 `anchor_text`
3. 失败则在该 message 内 `find(anchor_text)`，找到则插入标注
4. 仍失败：把标注追加到 payload 末尾的「⚠️ 无法精确定位的标注」段落

## 前端实现

### 1. 新 tab：DebugLogTab

**位置**：`web/apps/web/src/components/session/SessionDetail.tsx` 或会话页面布局组件 — 在右侧 tab 区新增「调试日志」。

**组件树**：

```
DebugLogTab
├─ DebugLogHeader (含「导出 Markdown」按钮，调 /api/sessions/{id}/payloads/export 并触发下载)
└─ PayloadList
   └─ PayloadCard (折叠)
      ├─ PayloadMeta (model/seq/time/finish_reason/counts)
      └─ PayloadBody (展开后渲染)
         ├─ MessageBlock × N (按 role 分块)
         │  ├─ RoleBadge
         │  ├─ MarkdownContent (react-markdown，复用现有依赖)
         │  ├─ ToolCallsList (assistant 的 tool_calls 格式化)
         │  └─ AnnotationLayer (划词标注 UI)
         └─ ToolsSchemaFold (折叠的 tools JSON)
```

### 2. 数据获取

用 TanStack Query（项目已有依赖）：
- `useQuery(['payloads', sessionId])` → 列表
- `useQuery(['payload', payloadId], ...)` → 单条详情 + 标注
- `useMutation` → 增删改标注

### 3. 划词标注

**库选择**：不引第三方库（评估过 `react-text-annotate` 等都偏旧）。手写极简实现：

- 监听 `MessageBlock` 内的 `onMouseUp`，读 `window.getSelection()`
- 若选区非空且在该 message 范围内：
  - 计算选区在 message 纯文本内的 offset（用 `Range.startOffset` + 遍历 textNode 累加）
  - 渲染浮窗「+ 标注」按钮（绝对定位到选区上方）
- 点击按钮 → Popover 输入 comment → 提交 → optimistic update → 高亮该 range

**已有标注的回显**：渲染 message 时遍历该 message 的标注，把对应 range 用 `<mark>` 包裹（按 offset 切分原文）；hover `<mark>` 显示 Tooltip 含 comment + 编辑/删除按钮。

**多个 offset 重叠时**：按起始位置切分，重叠区域叠加多个 mark 类。

### 4. 大 payload 截断

`MessageBlock` props 收到 `truncate?: boolean`。当 message 文本长度 > 32KB 时：
- 默认渲染前 4KB + `... [省略 {N} 字符] ...` + 后 4KB
- 显示「查看完整」按钮 → 加载完整后重新渲染（替换为完整版本）

注意标注高亮在截断模式下基于截断后的 offset 不可用，截断模式下不渲染标注，只显示「该 message 已截断，{N} 条标注隐藏，点击查看完整」。

## 文件清单

### 后端（host + core + server）

- ✏ `core/src/blade_agent/core/runtime/types.py` — `LLMRequestConfig` 不改（session_id 走 trace header，已有）
- ✨ `host/src/blade_agent/host/llm/payload_log.py` — `PayloadLoggingLLMClient` 装饰器
- ✨ `host/src/blade_agent/host/sessions/payload_log_store.py` — `PayloadLogStore`（含 schema、异步保序队列、CRUD）
- ✨ `host/src/blade_agent/host/sessions/payload_cleanup.py` — `cleanup_loop`
- ✏ `host/src/blade_agent/host/sessions/index.py` — 新增 `find_stale_unpinned(cutoff)` 方法
- ✏ `host/src/blade_agent/host/engine.py` — 装配 PayloadLoggingLLMClient + PayloadLogStore
- ✨ `server/src/blade_agent/server/routes/payload_logs.py` — REST endpoints
- ✏ `server/src/blade_agent/server/app.py` — 注册 router + lifespan 启动清理任务
- ✨ `tests/test_payload_log_store.py` — 异步保序 + 清理单测
- ✨ `tests/test_payload_log_routes.py` — REST endpoint 单测

### 前端（web）

- ✨ `web/packages/agent-kit/src/client/resources/payload-logs.ts` — REST client
- ✨ `web/packages/agent-kit/src/react/schemas/payload-log.ts` — arktype schemas
- ✨ `web/packages/agent-kit/src/react/hooks/usePayloadLogs.ts` — TanStack Query hooks
- ✨ `web/apps/web/src/components/debug-log/DebugLogTab.tsx`
- ✨ `web/apps/web/src/components/debug-log/PayloadList.tsx`
- ✨ `web/apps/web/src/components/debug-log/PayloadCard.tsx`
- ✨ `web/apps/web/src/components/debug-log/MessageBlock.tsx`
- ✨ `web/apps/web/src/components/debug-log/AnnotationLayer.tsx`
- ✨ `web/apps/web/src/components/debug-log/ExportButton.tsx`
- ✏ `web/apps/web/src/components/session/SessionDetail.tsx`（或现有 tab 容器）— 挂载 DebugLogTab

## 测试策略

### 单元测试

- `PayloadLogStore`：并发 enqueue 100 条 / 单 session，断言读出 seq 严格递增
- `PayloadLogStore`：多 session 并发，互不阻塞
- `PayloadLogStore.purge_session`：删除后 annotations 级联清空
- `PayloadLoggingLLMClient`：内层抛异常时主链路不受影响，store 记录 error
- `cleanup_loop`：mock SessionIndex，验证 stale 会话被清理，pinned 与活跃会话保留

### 集成测试

- 启动 server，触发一次 chat，断言 payload 落盘 + REST 可读
- 创建标注 → 导出 markdown → 断言含标注引用块

### 手工测试

- TUI / Web 端跑一次完整对话，进 DebugLogTab 检查渲染
- 划词标注 + 编辑 + 删除
- 导出 markdown 用编辑器打开校验

## 风险与降级

- **风险 1**：sqlite 写入瓶颈 → 单 session 慢 LLM 调用本身就慢，无瓶颈
- **风险 2**：服务崩溃丢失队列里未刷盘的 payload → 可接受（debug 数据，丢失少量无影响）
- **风险 3**：超长 payload 撑爆 sqlite → 单条 request_body_json `>1MB` 时压缩存储（gzip），读取时解压
- **风险 4**：标注锚点漂移（payload 内容理论上不可变，不会漂移；但万一存储编码差异导致 offset 不准） → 回退到 anchor_text 匹配
