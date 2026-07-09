# 技术设计

## 架构概览

本次变更分三层：后端 API 扩展、Python SDK 新能力、TS SDK 新能力。SDK 只封装核心流程（Session 管理、Headless 运行、Solution 上传/绑定、Trace 收集），其余 REST 接口不进 SDK。

```mermaid
graph TB
    subgraph "SDK 层"
        PY["Python SDK<br/>新增 resource"]
        TS["TS SDK<br/>新增 methods"]
    end
    subgraph "Server 层"
        ASSET_ROUTE["POST /api/session-assets/solutions"]
        SESSION_ROUTE["POST /api/sessions<br/>+session_solution_asset_id<br/>+compaction_ratio"]
        CHAT_SEND["chat:send<br/>+compaction_ratio"]
    end
    subgraph "Host 层"
        ASSET_STORE["SessionAssetStore"]
        ENGINE["Engine.create_session<br/>asset → session_solution"]
        COMPACTOR["CompactorFactory<br/>per-session/run ratio"]
    end
    subgraph "存储"
        FS["<data_dir>/session-assets/"]
        SQLITE["SessionIndex<br/>+compaction_ratio 列"]
    end

    PY --> ASSET_ROUTE
    PY --> SESSION_ROUTE
    PY --> CHAT_SEND
    TS --> ASSET_ROUTE
    TS --> SESSION_ROUTE
    TS --> CHAT_SEND
    ASSET_ROUTE --> ASSET_STORE
    SESSION_ROUTE --> ENGINE
    CHAT_SEND --> COMPACTOR
    ASSET_STORE --> FS
    ENGINE --> SQLITE
    COMPACTOR --> SQLITE
```

## 后端改动

### 1. Session Asset Store

**新增文件：** `host/src/blade_agent/host/session_asset_store.py`

负责 solution asset 的上传、校验、存储、加载和清理。放在 host 层，因为 engine 创建 session 时需要直接调用它加载 Solution。

```python
class SessionAssetStore:
    def __init__(self, base_dir: Path):
        self._base_dir = base_dir  # <data_dir>/session-assets/solutions

    async def upload_solution(
        self, user_id: str, zip_bytes: bytes
    ) -> AssetMetadata:
        """校验 zip → 解压到临时目录 → 验证 solution.yaml → 原子 rename → 返回 metadata"""

    def load_solution(self, user_id: str, asset_id: str) -> Solution:
        """从 asset store 加载 Solution 对象（检查 TTL 未过期）"""

    def get_metadata(self, user_id: str, asset_id: str) -> AssetMetadata | None:
        """读取 asset metadata，None 表示不存在或已过期"""

    async def cleanup_expired(self) -> int:
        """删除超过 TTL 的 asset，返回删除数量"""

    def count_user_assets(self, user_id: str) -> int:
        """当前用户的 asset 数量"""
```

**关键设计决策（来自 Codex review 修正）：**

1. **原子写入**：解压到 `<asset_id>.tmp/` 临时目录，校验全部通过后 `rename` 为正式目录。失败时清理 tmp 目录，避免半成品。

2. **Solution 加载不污染全局 registry**：加载使用独立的 `_load_solution()` 函数（参考 `SolutionRegistry._load_solution` 逻辑），不调用 `SolutionRegistry.load_from_dir()`，避免 `register=True` 默认行为污染全局。加载后的 Solution 通过 `engine._session_local_solutions` 绑定到 session。

3. **TTL 检查在 load 时强制执行**：`load_solution()` 读取 `metadata.json` 后检查 `expires_at`，过期则抛出 404，不依赖后台清理的时效性。

4. **竞态处理**：load 和 cleanup 之间的竞态通过 "先 load 到内存再处理" 解决——`create_session` 调用 `load_solution()` 获得 Solution 对象后，Solution 已不再依赖 asset 目录。cleanup 删除目录不影响已创建的 session。

5. **user_id 安全**：认证层的 user_id 是 UUID 格式，直接用作路径安全。额外做 `_safe_dir_name()` 校验确保不含 `/`、`\`、`..`。

**安全措施：**

| 检查项 | 实现 |
|--------|------|
| zip 大小 | `len(zip_bytes) <= MAX_ZIP_SIZE (100MB)` |
| 解压总大小 | 逐文件累加，超过 `MAX_UNPACK_SIZE (500MB)` 时中止并清理 |
| 文件数量 | 最大 `MAX_FILE_COUNT (10000)` 个条目 |
| 路径穿越 | 对每个 `ZipInfo.filename` 做分隔符归一化、拒绝绝对路径、拒绝 `..`、`resolved.relative_to(dest)` 校验 |
| 非普通文件 | 跳过 symlink、目录类特殊条目（`is_dir()` 之外的）、Windows 反斜杠路径 |
| solution.yaml | 解压后独立加载验证，加载失败则拒绝 |
| 用户配额 | `count_user_assets() >= MAX_ASSETS_PER_USER (50)` 时拒绝 |

**目录结构：**

```
<data_dir>/session-assets/solutions/<user_id>/<asset_id>/
  source.zip
  unpacked/
    solution.yaml
    roles/
    skills/
  metadata.json
```

**TTL 默认 24 小时。**

### 2. 新增 API Route

**新增文件：** `server/src/blade_agent/server/routes/session_assets.py`

```python
router = APIRouter(prefix="/api/session-assets", tags=["session-assets"])

@router.post("/solutions")
async def upload_solution_asset(
    file: UploadFile,
    auth: AuthUser = Depends(get_current_auth),  # 复用现有认证依赖
) -> UploadSolutionResponse:
    """上传 solution zip，返回 asset_id + metadata"""
```

路由在 `create_app()` 中通过 `app.include_router()` 注册（不是 lifespan）。

### 3. 扩展 Session 创建

**修改文件：** `server/src/blade_agent/server/routes/sessions.py`

`CreateSessionRequest` 新增字段：

```python
session_solution_asset_id: str | None = None
compaction_ratio: float | None = Field(None, ge=0, lt=1)
```

新增校验器：
- `session_solution_asset_id` 与 `solution_id`、`template_id`、`primary_skill_id` 互斥
- `session_solution_asset_id` 允许搭配 `biz_role_id`（更新现有 `biz_role_id requires solution_id` 规则）

路由处理：当 `session_solution_asset_id` 存在时：
1. 从 `SessionAssetStore.load_solution()` 加载 Solution 对象
2. 将 Solution 作为 `session_solution` 传给 `engine.create_session()`
3. `compaction_ratio` 一并传给 `engine.create_session()`

### 4. SessionInfo 扩展

**修改文件列表及改动点：**

| 文件 | 改动 |
|------|------|
| `sessions/_index_models.py` | `compaction_ratio: float \| None = None` |
| `sessions/index.py` | `_ensure_column("compaction_ratio", "REAL")`；`create()` 参数；`_SELECT_COLUMNS` |
| `sessions/_index_serialization.py` | `row_to_info()` 读取；`_session_to_dict()` 序列化 |
| `sessions/manager.py` | `create_session()` 接收 `compaction_ratio` 参数 |

`compaction_ratio` 作为 `SessionIndex.create()` 的参数**一次性写入**（与 intent、model 等同步），不事后补写。

### 5. compaction_ratio 多层级覆盖

**核心修正：使用 `is not None` 而非 `or`**，因为 `0` 是合法值（表示禁用压缩）。

**新增辅助函数**（放在 `_engine_compaction.py`）：

```python
def resolve_compaction_ratio(
    run_override: float | None,
    session_info: SessionInfo | None,
    global_ratio: float,
) -> float:
    if run_override is not None:
        return run_override
    if session_info is not None and session_info.compaction_ratio is not None:
        return session_info.compaction_ratio
    return global_ratio
```

**`_build_compactor` 修改：**

```python
def _build_compactor(
    session_id: str,
    *,
    history_store=None,
    context_builder=None,
    llm=None,
    compaction_ratio_override: float | None = None,  # 新增
) -> Compactor:
    session_info = session_manager.get(session_id)
    effective_ratio = resolve_compaction_ratio(
        compaction_ratio_override, session_info, compaction_ratio
    )
    # 用 effective_ratio 构建 CompactionConfig
```

**`compaction_enabled` 动态化：**

`ChatOrchestrator` 构造时的 `compaction_enabled=config.compaction_ratio > 0` 改为在 `_run_chat` 内按 effective ratio 动态判断：

```python
# 之前：构造级 self._compaction_enabled = compaction_enabled
# 之后：在 _run_chat 中
effective_ratio = resolve_compaction_ratio(
    request.compaction_ratio, session_info, self._global_compaction_ratio
)
if effective_ratio > 0:
    # 执行压缩逻辑
```

**全链路透传（ChatRequest → ChatService → ForkResumeMixin → ChatOrchestrator）：**

| 文件 | 改动 |
|------|------|
| `orchestrator/chat_types.py` | `ChatRequest` 新增 `compaction_ratio: float \| None = None` |
| `orchestrator/chat.py` | `_run_chat` 使用 `request.compaction_ratio` |
| `_chat_service.py` | `__call__` 接收 `compaction_ratio` 并传入 ChatRequest |
| `fork_resume.py` | `_chat` 接收 `compaction_ratio` 并传给 ChatService |
| `socket_schemas/__init__.py` | `ChatSend` 新增 `compaction_ratio: float \| None = Field(None, ge=0, lt=1)` |
| `socketio_handlers.py` | 提取 `compaction_ratio` 加入 `chat_kwargs` |

### 6. 后台清理任务

**修改文件：** `server/src/blade_agent/server/app.py`

复用 orphan reaper 的 `while True: sleep; try/except` 模式：

```python
async def _run_asset_cleanup(store: SessionAssetStore, interval: float = 3600):
    while True:
        await asyncio.sleep(interval)
        try:
            count = await store.cleanup_expired()
            if count:
                logger.info("cleaned up %d expired session assets", count)
        except Exception:
            logger.debug("asset cleanup failed (non-fatal)", exc_info=True)
```

在 `_lifespan` 中 `asyncio.create_task()` 启动，`finally` 中 cancel。

### 7. Engine 装配

**修改文件：** `host/src/blade_agent/host/engine.py`

- `__init__` 中创建 `SessionAssetStore` 实例（`base_dir = data_dir / "session-assets" / "solutions"`）
- 暴露 `session_asset_store` 属性供 server 路由使用

**修改文件：** `host/src/blade_agent/host/_engine_session_create.py`

- `create_session()` 新增 `compaction_ratio: float | None = None` 参数
- 传给 `SessionManager.create_session()` 原子写入

## Python SDK 改动

SDK 只封装核心流程，不做全 API 覆盖。Python SDK **不做 resource-based 重构**（避免破坏现有用户），而是在 `BladeAgentClient` 上新增方法。

> 原设计计划重构为 resource-based，但考虑到 SDK 只做核心流程（Session/Headless/Solution/Trace），现有 `BladeAgentClient` 的扁平结构已经够用，且 resource 重构会破坏所有现有调用方。改为 additive 方式新增方法。

### 新增类型

**新增文件：** `agent-kit-python/src/blade_agent_kit/types.py`

```python
@dataclass(frozen=True)
class ExistingSolutionRef:
    solution_id: str
    biz_role_id: str | None = None  # None = 让后端自动选择

@dataclass(frozen=True)
class PreparedSolutionAsset:
    asset_id: str
    biz_role_id: str | None = None

@dataclass(frozen=True)
class SessionProfile:
    solution: ExistingSolutionRef | PreparedSolutionAsset | None = None
    model: str | None = None
    compaction_ratio: float | None = None
    enable_thinking: bool | None = None
    memory_enabled: bool | None = None
    disable_tools: list[str] | None = None
    env: dict[str, str] | None = None

@dataclass(frozen=True)
class RunOptions:
    headless: bool = False
    output_schema: dict | type | None = None
    runtime_env: dict[str, str] | None = None
    timeout_secs: float = 300
    trace: bool = False
    compaction_ratio: float | None = None
    model: str | None = None

@dataclass(frozen=True)
class PreparedSolution:
    asset_id: str
    solution_id: str
    roles: list[str]
    expires_at: str

@dataclass(frozen=True)
class RunResult:
    session_id: str
    chat_run_id: str | None
    result: Any
    events: list[dict]

@dataclass(frozen=True)
class RunTrace:
    events: list[dict]
    history: list[dict]
    result: Any
    config_snapshot: dict
```

### 新增方法（在 BladeAgentClient 上）

```python
class BladeAgentClient:
    # --- Solution 准备 ---
    async def prepare_solution(self, dir_path: str | Path) -> PreparedSolution:
        """打包目录为 zip → POST /api/session-assets/solutions"""

    async def ensure_solution(self, registry_id: str) -> dict:
        """POST /api/solutions/ensure-from-registry"""

    # --- Session 创建（带 Profile）---
    async def create_session_with_profile(
        self, intent: str, profile: SessionProfile
    ) -> Session:
        """
        1. 将 profile.solution 转为 session_solution_asset_id 或 solution_id
        2. POST /api/sessions（含 compaction_ratio）
        3. 如果 profile.env 非空，设置 session env
        """

    # --- Run ---
    async def run(
        self, session_id: str, message: str, options: RunOptions | None = None
    ) -> RunResult:
        """
        1. 构建 ChatSendPayload（含 headless、output_schema、runtime_env、compaction_ratio）
        2. 通过 Socket.IO chat:send 发送
        3. 收集事件流直到 chat:end 或 system:error
        4. 超时后发送 chat:stop
        5. 返回 RunResult
        """

    async def collect_trace(self, run: RunResult) -> RunTrace:
        """
        聚合 history API 数据 + run 事件：
        1. GET /api/sessions/{id}/history
        2. 从 run.events 中提取配置快照
        3. 返回 RunTrace
        """
```

### 保持现有方法不变

`create_session`、`get_session`、`get_history`、`chat`、`headless.run` 等现有方法和返回类型**完全不变**。新增方法是纯增量，不影响现有用户代码。

## TS SDK 改动

### 新增类型

**新增文件：** `web/packages/agent-kit/src/client/types/sdk-profile.ts`

```typescript
interface ExistingSolutionRef {
  kind: "existing"
  solutionId: string
  bizRoleId?: string
}

interface PreparedSolutionAsset {
  kind: "prepared"
  assetId: string
  bizRoleId?: string
}

interface SessionProfile {
  solution?: ExistingSolutionRef | PreparedSolutionAsset
  model?: string
  compactionRatio?: number
  enableThinking?: boolean
  memoryEnabled?: boolean
  disableTools?: string[]
  env?: Record<string, string>
}

interface RunOptions {
  headless?: boolean
  outputSchema?: Record<string, unknown>
  runtimeEnv?: Record<string, string>
  timeoutMs?: number
  trace?: boolean
  compactionRatio?: number
  model?: string
}

interface PreparedSolution {
  assetId: string
  solutionId: string
  roles: string[]
  expiresAt: string
}

interface RunResult {
  sessionId: string
  chatRunId?: string
  result: unknown
  events: unknown[]
}

interface RunTrace {
  events: unknown[]
  history: unknown[]
  result: unknown
  configSnapshot: Record<string, unknown>
}
```

### SolutionsResource 扩展

**修改文件：** `web/packages/agent-kit/src/client/resources/solutions.ts`

```typescript
async prepareFromZip(file: File | Blob): Promise<PreparedSolution>
// 注意：不提供 prepareFromDirectory()，因为浏览器无法读目录
// Node.js 用户直接用 REST API 或自行 zip 后调用 prepareFromZip

async ensureFromRegistry(registryId: string): Promise<{ solutionId: string }>
```

### SessionsResource 扩展

**修改文件：** `web/packages/agent-kit/src/client/resources/sessions.ts`

```typescript
async createWithProfile(params: {
  intent: string
  profile: SessionProfile
}): Promise<Session>
```

### 新增 RunsResource

**新增文件：** `web/packages/agent-kit/src/client/resources/runs.ts`

```typescript
class RunsResource {
  async run(sessionId: string, message: string, options?: RunOptions): Promise<RunResult>
  async collectTrace(run: RunResult): Promise<RunTrace>
}
```

### BladeClient 扩展

**修改文件：** `web/packages/agent-kit/src/client/blade-client.ts`

```typescript
runs = new RunsResource(this)
```

### Socket 类型更新

`ChatSend` socket schema 新增 `compaction_ratio` 后，需要同步更新 `types/socket-events.ts` 中的 `ClientToServerEvents["chat:send"]` 类型（通过 `pnpm gen:types:check` 或手动更新）。

## 测试策略

### 单元测试

1. **Session Asset Store 安全**（`tests/test_session_asset_store.py`）
   - 正常 zip 上传、加载、metadata 读取
   - 路径穿越拒绝（`../`、绝对路径、反斜杠）
   - zip bomb 检测（解压大小超限）
   - 文件数量超限
   - 用户配额满时拒绝
   - TTL 过期后 load 拒绝
   - 过期 cleanup 删除
   - 缺少 solution.yaml 拒绝
   - 临时目录失败时清理

2. **compaction_ratio 多层级**（`tests/test_compaction_override.py`）
   - `resolve_compaction_ratio` 三层覆盖逻辑
   - `0` 值正确覆盖（不被跳过）
   - 未指定时 fallback 到全局
   - 全局为 0 但 session/run 非 0 时正确启用

### 集成测试

1. **Python SDK 完整流程**（`agent-kit-python/tests/e2e/test_profile_flow.py`）
   - prepare solution → create session with profile → run → collect trace
   - 验证 solution 绑定生效
   - 验证 compaction_ratio 参数传递

## 修改文件清单

| 层 | 文件 | 改动类型 |
|----|------|----------|
| host | `session_asset_store.py` | 新增 |
| host | `engine.py` | 修改 - 装配 asset store |
| host | `_engine_session_create.py` | 修改 - 新增 compaction_ratio 参数 |
| host | `_engine_compaction.py` | 修改 - resolve 函数 + override 参数 |
| host | `sessions/_index_models.py` | 修改 - 新增字段 |
| host | `sessions/index.py` | 修改 - 新增列、create 参数 |
| host | `sessions/_index_serialization.py` | 修改 - 序列化 |
| host | `sessions/manager.py` | 修改 - create 参数 |
| host | `orchestrator/chat_types.py` | 修改 - ChatRequest 新增字段 |
| host | `orchestrator/chat.py` | 修改 - 动态 compaction_enabled |
| host | `_chat_service.py` | 修改 - 透传 compaction_ratio |
| host | `fork_resume.py` | 修改 - 透传 compaction_ratio |
| server | `routes/session_assets.py` | 新增 |
| server | `routes/sessions.py` | 修改 - 新增字段 |
| server | `socket_schemas/__init__.py` | 修改 - ChatSend 新增字段 |
| server | `socketio_handlers.py` | 修改 - 提取 compaction_ratio |
| server | `app.py` | 修改 - 注册路由、启动清理任务 |
| SDK-py | `types.py` | 新增 |
| SDK-py | `client.py` | 修改 - 新增方法 |
| SDK-ts | `types/sdk-profile.ts` | 新增 |
| SDK-ts | `resources/solutions.ts` | 修改 |
| SDK-ts | `resources/sessions.ts` | 修改 |
| SDK-ts | `resources/runs.ts` | 新增 |
| SDK-ts | `blade-client.ts` | 修改 |
| tests | `test_session_asset_store.py` | 新增 |
| tests | `test_compaction_override.py` | 新增 |
| tests-e2e | `test_profile_flow.py` | 新增 |
