# 技术设计：开发者耗时瀑布与全会话统计

## 1. 架构概览

```mermaid
flowchart LR
  subgraph core
    L[agent_loop<br/>模型请求/工具边界采样]
  end
  subgraph host
    H1[orchestrator/chat.py<br/>root chat run 边界]
    H2[_engine_fork_helper.py<br/>子运行边界]
    H3[sessions/compaction/compactor.py<br/>压缩边界]
    H4[sessions/history.py<br/>JSONL + 注解]
    H5[projections/*<br/>live/history 同源投影]
    H6[sessions/session_stats.py<br/>纯折叠]
  end
  subgraph server
    S1[SocketBridge<br/>turn_timing 注解]
    S2[GET /api/sessions/id/stats]
  end
  L -->|消息字段| H4
  L -->|事件 payload| H5
  H1 -->|run_timing 注解| H4
  H2 -->|run_timing 注解| H4
  H3 -->|compaction.data| H4
  S1 -->|turn_timing 注解| H4
  H4 --> H5
  H4 --> H6
  H6 --> S2
  H5 -->|TurnProjection| W[web 内置开发者视图]
  S2 -->|SessionStats| W
```

数据流分两条：**投影契约**（`TurnProjection` 增加时序字段，live 与 history 共用同一
组持久化事实）与**统计折叠**（服务端直接读 JSONL 的条目 + 注解，纯函数算出全会话指
标）。

## 2. 最终字段契约

### 2.1 持久化消息字段（assistant message body）

| 字段 | 类型 | 语义 | 写入点 |
| --- | --- | --- | --- |
| `_started_at` | `str \| None` | provider 请求起点的 UTC ISO | `core/runtime/loop.py` 请求前采样 |
| `_duration_ms` | `int \| None` | 逻辑请求总耗时（monotonic 差值，含 provider 内部重试与退避，排除非 provider 插入区间） | 同上，结束时结算 |
| `_first_token_ms` | `int \| None` | 请求起点到最终保留输出的首个有效 delta；无则缺省 | 同上 |
| `_stream_duration_ms` | `int \| None` | 首个有效 delta 到请求结束；无首 token 则缺省 | 同上 |

`_started_at` / `_duration_ms` 与首 token 拆分相互独立：没有首 token 不影响总时长，
没有总时长不影响已有首 token 拆分。`_duration_ms` 为 `None` 表示未知，不使用 0 代替。

### 2.2 持久化 tool 消息字段

| 字段 | 类型 | 语义 |
| --- | --- | --- |
| `_started_at` | `str \| None` | 工具真正进入执行的 UTC ISO |
| `_duration_ms` | `int` | 工具实际执行时长（已有字段，保持） |

### 2.3 注解（既有 detached annotation 通道）

新增一种 detached annotation kind：`run_timing`。`DETACHED_ANNOTATION_KINDS` 增补该
kind，使 `truncate_to`、搜索索引签名、`build_turns_from_history` 的既有语义保持一致。

```json
{
  "kind": "run_timing",
  "loop_name": "root" | "agent:ab12cd34",
  "timestamp": "<UTC ISO，注解落盘时间>",
  "data": {
    "run_id": "<uuid>",
    "scope": "chat" | "subagent",
    "anchor_entry_id": "<该运行首条 assistant turn 的持久化 entry id>",
    "parent_fork_tool_call_id": "<子运行才有>",
    "started_at": "<UTC ISO>",
    "duration_ms": 12345,
    "status": "completed" | "failed" | "cancelled" | "paused"
  }
}
```

`anchor_entry_id` 是可达性判定的依据：统计只纳入 anchor 仍在当前有效条目集合中的运行
记录，从而天然排除 rewind 掉的子运行，无需另造分支规则。[I7]

### 2.4 压缩记录

`kind: "compaction"` 条目的 `data` 增加：

| 字段 | 类型 | 语义 |
| --- | --- | --- |
| `started_at` | `str \| None` | 压缩运行起点的 UTC ISO |
| `duration_ms` | `int \| None` | 压缩运行时长（含归档与 token 计算，标注为"上下文压缩"） |

### 2.5 投影契约（`TurnProjection` / `ToolCallProjection`）

```python
class RunTiming(BaseModel):
    run_id: str
    scope: Literal["chat", "subagent"]
    loop_id: str
    started_at: str | None = None
    duration_ms: int | None = None
    status: Literal["completed", "failed", "cancelled", "paused", "incomplete"]

class ToolCallProjection(BaseModel):
    ...
    started_at: str | None = None        # 新增：真实执行起点
    subagent_runs: list[RunTiming] = []  # 新增：该 tool call 派生的子运行区间

class TurnProjection(BaseModel):
    ...
    duration_ms: int | None = None       # 语义变更：模型请求区间；None 表示未知
    started_at: str | None = None        # 语义变更：模型请求墙钟起点
    has_reported_timing: bool = False    # 新增：started_at 是否来自生产者上报
```

`has_reported_timing` 是 I2 的落地手段：`started_at` 在旧会话上会回落到落盘时刻、
在流式只收到 `loop:turn` 时会用到事件时间，瀑布只承认 `true` 的起点，其余按"未知"
排除并计数。折叠时真实值优先，避免先到的回落值把 native 轮次钉在错误时刻。

`duration_ms` 由 `int = 0` 改为 `int | None = None` 是**契约变更**，需要同步：

- `host/projections/{types,_state,_builder_helpers,_history_dispatch,builder,_compaction}.py`
- `web/packages/agent-client/src/schemas/projection.ts` 与 `shared/projection/{state,builder,history}.ts`
- `web/apps/web/src/agent/schemas/projection.ts`
- `web/apps/web/src/agent/stores/chat-store.ts`
- `web/packages/agent-react/src/components/AssistantTurnBlock.tsx`（耗时消费）
- `web/apps/web/src/agent/components/chat/AssistantTurnBlock.tsx`
- `ba/internal/host/projections/{builder.go,builder_helpers.go,types.go}`（读 `_started_at`/`_duration_ms`）
- `agent-kit-python/src/blade_agent_kit/payloads.py`（如镜像投影字段）

未知时长为 `None`：既有的 `> 0` 判定天然兼容 `None`，`AssistantTurnBlock` 的累加逻辑
不需要改语义，只需把类型放宽。

### 2.6 live 与 history 的取数规则

| 记录 | live 取值 | history 取值 |
| --- | --- | --- |
| 模型 `started_at` | `llm:response:done` / `llm:content:done` payload 的 `started_at`；进行中回落到 `loop:turn` 事件时间（只画起点） | assistant 消息的 `_started_at`；缺失回落 `entry.timestamp`（旧会话） |
| 模型 `duration_ms` | payload 的 `duration_ms` | assistant 消息的 `_duration_ms` |
| 模型首 token 拆分 | payload 的 `first_token_ms` / `stream_duration_ms` | assistant 消息的同名字段 |
| 工具 `started_at` | `tool:result:done` payload 的 `started_at` | tool 消息的 `_started_at` |
| 工具 `duration_ms` | `tool:result:done` payload 的 `duration_ms` | tool 消息的 `_duration_ms` |
| 压缩 `started_at`/`duration_ms` | `compaction:start`/`end`/`error` 事件的 payload | compaction 条目 `data` |
| 子运行区间 | `run_timing` 注解（持久化后才有）；进行中只有父工具 `started_at` 起点 | `run_timing` 注解 |
| 起点可信度 | `llm:*:done` / `tool:result:done` payload 带 `started_at` 时为 true | 消息带 `_started_at` 时为 true |
| `first_token_delivery_ms` | `llm:first_token:delivered` 事件 | `turn_timing` 注解（保持现状） |

live 侧 `TurnState` 新增 `model_started_at: str | None` 与 `model_duration_ms: int | None`，
`snapshot()` 只在两者被 payload 填充后使用它们，否则输出 `None`；不再用
`finished_at - started_at` 冒充模型时长。

## 3. 采集实现

### 3.1 core `agent_loop`

每个 turn 的局部状态改为：

```python
llm_started_at: float | None = None        # monotonic，首次尝试起点，不因重试重置
llm_started_at_iso: str | None = None      # 同一执行边界采样的 UTC ISO
llm_excluded_ms: float = 0.0               # 非 provider 插入区间累计
llm_gap_started_at: float | None = None    # 当前插入区间起点
first_token_at: float | None = None        # 最终保留输出的首个有效 delta
```

- 请求前：`llm_started_at = time.monotonic()`；`llm_started_at_iso = datetime.now(timezone.utc).isoformat()`。
- `_on_delta` 收到 `_stream_reset`：只重置 `first_token_at`，**不**重置
  `llm_started_at`/`llm_started_at_iso`，使重试等待计入首 token 前阶段。
- `_on_delta` 收到 `_timing_gap_start` / `_timing_gap_end`：累计插入区间并从总时长中
  扣除。`CompactionRetryLLMClient` 在强制压缩前后各发一次。
- 结束（成功、异常、取消）：`_attach_request_timing(message, finished_at)`。

```python
def _attach_request_timing(message: Entry, finished_at: float) -> None:
    if llm_started_at is None:
        return
    message["_started_at"] = llm_started_at_iso
    total = (finished_at - llm_started_at) * 1000 - llm_excluded_ms
    if llm_gap_started_at is not None:
        total -= (finished_at - llm_gap_started_at) * 1000
    message["_duration_ms"] = max(0, round(total))
    if first_token_at is not None:
        message["_first_token_ms"] = round((first_token_at - llm_started_at) * 1000)
        message["_stream_duration_ms"] = round((finished_at - first_token_at) * 1000)
```

`llm:response:done` / `llm:content:done` payload 增加 `started_at` 与 `duration_ms`。
`tool:start` 事件 payload 不新增字段（避免无消费者的事件面扩大），工具起点由
`tool:result:done` 的 `started_at`（执行开始时刻，不是结果时刻）与 tool 消息承载。

### 3.2 工具

`tool_started_at = time.monotonic()` 处同时采样 `tool_started_at_iso`，
`tool:result:done` payload 增加 `started_at`，tool 消息写入 `_started_at`。
排队与待审批不进入该分支，天然不产生跨度。

### 3.3 压缩

`Compactor.run` 与 `_commit_inline_archive_result` 在 `compaction:start` 处采样起点，
三条 append 路径写入 `data.started_at` / `data.duration_ms`。live builder 的
`_active_compactions` 缓存 start，不再用最新事件时间当起点。

### 3.4 子智能体与 root 运行

- `spawn_fork_agent`：在 `emit("agent:start")` 同一执行边界采样起点，`finally` 中结算
  duration，写一条 `run_timing`（scope=subagent）。`anchor_entry_id` 取 child loop 的
  首个持久化条目 id；若子运行未产生任何条目，用父工具调用 id 作为锚点并以空字符串表
  示不可达（该运行不进入统计样本）。
- `Engine._run_chat`：`started = time.monotonic()` 处采样 `started_at`，在
  interrupted / failed / success 三条退出路径各写一条 `run_timing`（scope=chat）。
  `anchor_entry_id` 取本次运行的 `first_turn_id`（其持久化条目 id 与之一致）。

### 3.5 缓存失效

`SessionManager.history_store()` 的缓存键由单文件大小改为
`history_stat_signature(path)`（`size:mtime_ns`），与 `SessionSearchIndex`、Go host 的
口径一致，修复同尺寸原地改写后取到陈旧 store 的问题。[I7]

## 4. 全会话统计

### 4.1 模块

新增 `host/src/blade_agent/host/sessions/session_stats.py`：

```python
@dataclass(frozen=True, slots=True)
class SessionStatsSnapshot:
    branch_tip: str | None
    entries: list[dict[str, Any]]      # 分支链（metadata，不物化大工具正文）
    child_entries: list[dict[str, Any]] # 子 loop 继续链
    annotations: list[dict[str, Any]]   # turn_timing / run_timing / post_chat_followup
    deprecated_ids: frozenset[str]

def fold_session_stats(snapshot: SessionStatsSnapshot, *, as_of: str) -> dict[str, Any]: ...

def load_session_stats_snapshot(store, branch_tip: str | None) -> SessionStatsSnapshot: ...
```

`fold_session_stats` 是纯函数，不读磁盘、不访问 DB。`load_session_stats_snapshot` 只有
metadata 读取（`entries(materialize_external=False)` 语义），在 Engine 层用现有阻塞卸
载方式（sync `def` 路由由 Starlette 线程池执行）接入。

### 4.2 响应语义

```json
{
  "branch_tip": "<entry id|null>",
  "as_of": "<UTC ISO>",
  "main": { "model_requests": {...}, "tools": {...}, ... },
  "subagents": {...},
  "total": {...}
}
```

wire 命名遵循仓库惯例使用 snake_case（不模仿外部参考实现的 camelCase）。
`main` / `subagents` 互斥采样；`total` 合并原始分子分母后计算，不平均两个平均数。
每个指标自带 `{value|None, sample_count, coverage}` 形状，缺少样本返回 null。

### 4.3 路由与授权

`server/src/blade_agent/server/routes/sessions.py` 新增：

```python
@router.get("/{session_id}/stats")
def get_session_stats(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_readable_session(engine, session_id, user_id)
    return engine.get_session_stats(session_id)
```

同步 `def` 使 FastAPI 在线程池执行，不阻塞事件循环。授权沿用 `_get_readable_session`
（owner 或 `session.shared`）。Go 路由表无该子路径、nginx 无对应 location，走
`location /api/` → Python fallback，无需改动 Go 与 nginx。[I4]

### 4.4 Web

- `web/apps/web/src/lib/session-stats-api.ts`：`getSessionStats(sessionId, { signal })`，
  经 `agent/api/client.ts` 的 `getClient()`（即 `BladeClient`）发请求。
- `web/apps/web/src/hooks/use-session-stats.ts`：React Query，key
  `["session-stats", sessionId]`，刷新时机由页面按生命周期事件触发；失败保留上次结果
  并标记为陈旧。
- `web/apps/web/src/components/.../SessionStatsBadge.tsx`：容器与展示（`agent/` 之外）。
- `ChatView` 新增可选 prop `renderComposerStats?: (sessionId: string) => ReactNode`；
  仅在 `renderMode === "developer"` 时调用，结果传给 `ChatInput` 的新 prop
  `slotBelowActions`。普通/精简视图既不调用也不挂载，因而不发统计请求。

## 5. 瀑布

### 5.1 目录

```
web/apps/web/src/agent/components/chat/latency-waterfall/
  records.ts            纯记录映射（TurnProjection[] → WaterfallRecord[]）
  coordinates.ts        四模式坐标 + 并集压缩 + 闭区间相交
  LatencyWaterfall.tsx  概览 UI 与交互
  index.ts
```

只使用相对导入与 `@blade-hq/*`，保证浏览器扩展可编译。

### 5.2 记录映射

`buildWaterfallRecords(turns)` 先按稳定顺序为每条输入记录分配 `ordinal`，再产出：

- 输入泳道：user / context / system notification turn → 点记录（`durationMs = null`）。
- 模型泳道：assistant `kind === "message"` → 模型记录；`kind === "compaction"` → 压缩
  记录。
- 工具泳道：每个 `tool_call` → 工具记录；`subagent_runs[]` → 子运行外层记录。

记录 id 为复合稳定键：`${lane}:${kind}:${turnId}:${toolCallId ?? ordinal}`。

### 5.3 坐标

```ts
type Mode = "sequence" | "duration" | "time" | "actual"
```

- `sequence`：`span = [ordinal, ordinal + 1]`。
- `time`：`[start, start]`（只画起点标记）。
- `actual`：`[start, start + duration]`。
- `duration`：对全体有效区间求覆盖并集 `U`，按并集构造单调映射 `compact(t)`：
  位于 `U` 第 k 段 `[u_k, v_k]` 内的 `t` 映射为 `Σ_{i<k}(v_i-u_i) + (t-u_k)`。

时间域为 0 或只有一个点时不除零：给出固定最小可见范围，原始时长不变。NaN、无效
ISO、负数在映射阶段被过滤，并计入 `missingStartCount`。

### 5.4 交互要点

- 缩放/平移状态为 `{ scale, offsetMs }`，模式切换重置。
- 选区 `{ startMs, endMs }` 与模式相关；prepend 时真实时间模式保持绝对时间，压缩/序列
  模式重排即清除。
- 命中测试基于每条记录投影后的 span；起止用闭区间。
- 重叠：同一泳道按首次可用子行打包，父/子不互相遮挡；tooltip 列出落点上的全部记录。

## 6. 开发者记录表过滤

`DeveloperMessageList` 的改造顺序：

1. 先由**未过滤** `turns` 建立 `childTurnsByToolCallId` 与完整行索引（含子 loop 行）。
2. 由瀑布选区算出命中记录集合，再映射到行：行命中 = 该行任一记录区间与选区相交。
3. 保留命中行及其祖先行；父行标记为 `ancestorOnly`，不冒充直接命中。
4. 深层记录定位：通过复合锚点 `data-record-id` 找 `<details>`，逐层 `open = true`，
   `requestAnimationFrame` 后在滚动容器内 `scrollIntoView`。
5. 空结果仍渲染"加载更早"和"清除筛选"。

## 7. 测试策略

- **纯算法**（`records.ts` / `coordinates.ts`）：区间并集示例、闭区间端点、零域、非法
  输入、序列/起点模式语义。少量高价值用例。
- **Python 折叠**（`session_stats.py`）：核算例子、样本分母独立、压缩不减少旧样本、
  rewind/deprecated、去重键。
- **投影同源**（`tests/test_projection_*.py`）：同一批事实经 live 事件与 history 条目
  产生相同记录键/起点/时长/状态；无首 token、失败、取消、重试 reset 的定向回归。
- **REST**：`/api/sessions/{id}/stats` 的授权（非 owner 且未分享 → 403/404）与形状。
- **Web 组件**：`LatencyWaterfall` 的模式切换、选区提交、tooltip 内容；
  `DeveloperMessageList` 的过滤与祖先保留、深层定位。
- 使用真实浏览器（Chromium）做桌面/窄屏操作验收，mock 与类型检查不替代。

## 8. 安全考虑

- 统计接口沿用会话读取授权，不因 developer 模式放宽。
- 诊断 REST client 与瀑布 UI 留在内置 Web，不进 `agent-client` / `agent-react`。
- 新增字段全部是时序元数据，不含提示词或工具正文；统计读取使用 metadata 路径，不物
  化大工具正文。

## 9. 已知风险与取舍

- `duration_ms` 语义变更影响既有耗时消费者：以 `None` 表示未知，既有 `> 0` 判定兼容；
  同步两边 `AssistantTurnBlock` 与 chat-store。
- 旧会话没有新字段：时间模式排除并提示数量，等宽模式仍可用；不回填。
- Go host 的投影读取需要同步 `_started_at`/`_duration_ms`，否则 Go 服务路径下瀑布降级。
