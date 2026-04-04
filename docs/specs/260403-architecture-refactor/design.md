# 架构重构设计文档（终局方案 v2）

> 经 adversarial review（Skeptic / Architect / Minimalist 三视角）修订。
> 主要修正：core 协议精简为纯存储+纯调用契约；ExecutionRuntime 拆为 capability protocols；LLMClient 去可变状态改 per-request 配置；Projection 增加序号和分支归属；HistoryStore 所有读 API 显式传 branch_tip；TUI 也走 Projection。

## 动机

当前代码库的核心问题不是功能不够，而是**边界没有稳定下来**（引用 Codex 方案的诊断）。`engine.py`（1458 行）同时承担运行时内核、宿主资源管理、应用编排三种职责。`tools.py`（2484 行）混合了工具协议、宿主实现、prompt 约束。前端正在"重建运行时"而非消费稳定投影。

本次重构的目标是**一劳永逸地建立稳定的架构边界**，使得后续功能迭代（新工具源接入、新执行环境、模型切换、后台 agent 等）不需要再做架构级改动。

## 设计原则

1. **core 是最小化运行时内核** — 只保留协议定义和 Agent 主循环，不包含任何产品语义（UI 构建、mode 推断、tracing 等）
2. **host 是宿主能力层** — 实现所有协议，承载 session、tool host、sandbox、LLM、prompt 构建等全部具体实现
3. **server 只做传输 + 投影** — HTTP/WebSocket gateway + ProjectionBuilder
4. **协议只定义"能做什么"，不定义"怎么用"** — core 协议是能力契约，产品语义在 host 层表达
5. **Projection 是唯一的 UI 数据源** — web 和 tui 都消费 Projection，不存在第二套 UI 语义载体
6. **协议标记为 provisional** — 阶段 5（Projection + 前端）验证完毕后再 freeze，避免过早固化

## 一等概念

```mermaid
graph LR
    subgraph "6 个一等概念"
        RT["Runtime<br/>Agent 运行时内核<br/>(core)"]
        MP["ModePolicy<br/>模式策略<br/>(host)"]
        TH["ToolHost<br/>工具注册/路由/执行<br/>(core 协议, host 实现)"]
        ER["Execution Capabilities<br/>按能力拆分的执行协议<br/>(core 协议, host 实现)"]
        SS["SessionService<br/>会话生命周期+持久化<br/>(core 协议, host 实现)"]
        PJ["Projection<br/>UI 投影<br/>(host + server)"]
    end
```

## 模块边界

四个包，依赖方向严格向下：

```mermaid
graph TB
    subgraph "core (纯内核, ~300-500 行)"
        direction TB
        RL[runtime/loop.py<br/>Agent 主循环]
        RT[runtime/types.py<br/>ToolSpec, ToolResult, Entry...]
        RE[runtime/events.py<br/>Event + EventHandler]
        PT[protocols/tool_host.py<br/>ToolProvider + ToolApproval]
        PE[protocols/execution.py<br/>CommandRunner + FileSystem + SkillRunner]
        PH[protocols/history.py<br/>HistoryStore 纯存储]
        PL[protocols/llm.py<br/>LLMClient 无状态]
        HK[hooks.py<br/>Hook 协议]
    end

    subgraph "host (宿主能力层)"
        direction TB
        THS[tool_host/<br/>ToolRegistry + Providers]
        SES[sessions/<br/>SessionManager + JsonlHistoryStore<br/>+ ContextBuilder + ModeManager]
        EXE[execution/<br/>LocalExecutionRuntime<br/>SandboxManager + BackgroundManager]
        LLM[llm/<br/>LLMClient 实现 + OpenAICompat]
        SKL[skills/<br/>SkillRegistry + 渐进发现]
        MEM[memory/<br/>MemoryStore]
        ORC[orchestrator/<br/>ChatOrchestrator + PromptBuilder]
        HPJ[projections/<br/>ProjectionBuilder + TurnProjection]
    end

    subgraph "server (传输层)"
        direction TB
        ROU[routes/<br/>REST API]
        SIO[socketio/<br/>Socket.IO gateway]
        APP[app.py<br/>装配入口]
    end

    subgraph "tui (终端 UI)"
        TUI[消费 Projection]
    end

    subgraph "web (浏览器 UI)"
        WEB[消费 Projection]
    end

    RL --> RT & PT & PE & PL & HK

    THS --> PT
    SES --> PH
    EXE --> PE
    LLM --> PL
    ORC --> RL

    ROU --> ORC & HPJ
    SIO --> HPJ

    TUI --> ORC & HPJ

    WEB --> SIO & ROU

    style core fill:#e8f5e9,stroke:#2e7d32
    style host fill:#fff3e0,stroke:#e65100
    style server fill:#e3f2fd,stroke:#1565c0
```

### 依赖规则

- **core 无任何上游依赖**：纯 Python + pydantic，不依赖 SQLite/JSONL/HTTP/Docker，不包含任何产品语义
- **host 依赖 core**：实现协议、承载所有业务逻辑，包括 Projection 构建
- **server 依赖 host**：只做 HTTP/WebSocket 传输
- **tui 依赖 host**：通过 ProjectionBuilder 获取 UI 数据，与 web 消费相同的 Projection 结构
- **web 只依赖 server**：通过 REST + Socket.IO 消费投影

---

## 目录结构

```
core/src/blade_agent/core/              # blade-agent-core (~300-500 行)
├── runtime/
│   ├── __init__.py
│   ├── loop.py             # Agent 主循环（纯函数）
│   ├── types.py            # ToolSpec, ToolResult, ToolCallContext, Entry
│   └── events.py           # Event + EventHandler（保持现有设计）
├── protocols/
│   ├── __init__.py
│   ├── tool_host.py        # ToolProvider + ToolApproval
│   ├── execution.py        # CommandRunner + FileSystem + SkillRunner
│   ├── history.py          # HistoryStore（纯存储，无视图构建）
│   └── llm.py              # LLMClient（无状态，per-request 配置）
├── hooks.py                # Hook 系统（保持现有设计）
└── __init__.py

host/src/blade_agent/host/              # blade-agent-host (宿主能力层)
├── orchestrator/
│   ├── __init__.py
│   ├── chat.py              # ChatOrchestrator
│   └── prompt.py            # PromptBuilder
├── tool_host/
│   ├── __init__.py
│   ├── registry.py          # ToolRegistry 实现
│   ├── bash.py              # BashToolProvider
│   ├── file_ops.py          # FileToolProvider
│   ├── skill.py             # SkillToolProvider
│   ├── builtin.py           # BuiltinToolProvider
│   ├── fork.py              # ForkToolProvider
│   ├── langchain.py         # LangChainToolAdapter
│   └── remote.py            # RemoteToolProvider
├── sessions/
│   ├── __init__.py
│   ├── manager.py           # SessionManager
│   ├── index.py             # SessionIndex（SQLite）
│   ├── history.py           # JsonlHistoryStore
│   ├── context.py           # ContextBuilder（build_llm_context、infer_mode 等）
│   └── modes.py             # ModePolicy 定义 + ModeManager
├── execution/
│   ├── __init__.py
│   ├── local.py             # LocalExecutionRuntime（组合 sandbox + bg + skill runner）
│   ├── sandbox_mgr.py       # SandboxManager
│   ├── background.py        # BackgroundManager
│   └── langchain_runner.py  # LangChain 子进程执行器
├── sandbox/
│   ├── __init__.py
│   ├── protocol.py          # SandboxProvider 协议
│   ├── sandbox.py           # Sandbox 包装类
│   ├── local.py
│   └── docker.py
├── skills/
│   ├── __init__.py
│   ├── registry.py          # SkillRegistry
│   ├── loader.py            # ToolLoader
│   └── mcp.py               # McpRegistry
├── llm/
│   ├── __init__.py
│   ├── client.py            # LLMClient 实现
│   ├── compat.py            # OpenAICompat 规则
│   └── config.py            # LLMProfile, EngineConfig
├── memory/
│   ├── __init__.py
│   └── store.py             # MemoryStore
├── projections/
│   ├── __init__.py
│   ├── builder.py           # ProjectionBuilder
│   └── types.py             # TurnProjection, ContentBlock, PatchEnvelope
├── engine.py                # Engine（装配入口）
└── __init__.py

server/src/blade_agent/server/          # blade-agent-server (传输层)
├── routes/                  # REST API
├── socketio/                # Socket.IO gateway
│   └── bridge.py            # SocketBridge → ProjectionBuilder → Socket.IO
├── app.py                   # create_app 工厂
└── __init__.py
```

---

## 关键接口定义

### 1. 核心类型 (core/runtime/types.py)

```python
"""core 中的类型定义：所有层共享的数据契约。

设计约束：
- 只包含数据定义，不包含任何行为逻辑
- 不引用任何外部库（除 pydantic）
- 这些类型是跨层通信的契约，修改需谨慎
"""

@dataclass(frozen=True, slots=True)
class ToolSpec:
    """工具定义。

    命名空间规则——全局唯一 name 解决重名：
    - 内置工具: "Bash", "Read"（无前缀，BUILTIN_PROVIDERS 保证唯一）
    - 外部工具: "mcp:github:get_issues", "langchain:skill_a:get_weather"（带前缀）

    agent_loop 内部全部使用全局唯一 name 做分发、审批、暂停判断，
    不存在 name/llm_name 双轨。发给 LLM 时由 ToolRegistry 统一转换。
    """
    name: str               # 全局唯一标识
    display_name: str        # 中文展示名（UI 使用）
    description: str         # 工具描述（发给 LLM）
    parameters: dict[str, Any]  # JSON Schema


@dataclass(slots=True)
class ToolResult:
    output: str
    is_error: bool = False
    metadata: dict[str, Any] | None = None


@dataclass(frozen=True, slots=True)
class ToolCallContext:
    """工具调用上下文。由 ChatOrchestrator 创建，通过 agent_loop 传给 ToolProvider。"""
    session_id: str
    loop_name: str          # "root" or sub-agent id
    cwd: str
    event_handler: Any      # EventHandler | None


@dataclass(frozen=True, slots=True)
class LLMRequestConfig:
    """每次 LLM 请求的不可变配置。替代可变的 set_model/set_thinking。

    由 ChatOrchestrator 根据 session 配置 + 用户实时选择构造，
    传给 LLMClient.complete()。LLMClient 本身不持有可变状态。
    """
    model: str | None = None          # None = 使用默认模型
    enable_thinking: bool | None = None  # None = 使用默认值
    extra_headers: dict[str, str] | None = None
```

### 2. ToolProvider 协议 (core/protocols/tool_host.py)

```python
"""工具提供者 + 审批协议。"""

@runtime_checkable
class ToolProvider(Protocol):
    @property
    def name(self) -> str: ...
    def list_tools(self) -> list[ToolSpec]: ...
    async def call_tool(
        self, tool_name: str, arguments: dict[str, Any], *, context: ToolCallContext
    ) -> ToolResult: ...


class ApprovalDecision(str, Enum):
    APPROVE = "approve"
    DENY = "deny"
    ASK_USER = "ask_user"

@dataclass
class ApprovalResult:
    decision: ApprovalDecision
    reason: str = ""
    modified_arguments: dict[str, Any] | None = None


class ToolApproval(Protocol):
    """工具执行前审批。

    实现：HookBasedApproval, LLMClassifierApproval, AlwaysApprove, CompositeApproval
    """
    async def check(
        self, tool_name: str, arguments: dict[str, Any], context: ToolCallContext
    ) -> ApprovalResult: ...
```

### 3. Execution Capability Protocols (core/protocols/execution.py)

```python
"""按能力拆分的执行协议。

Review 修正：原 ExecutionRuntime 是 God Interface。
拆为 3 个独立 capability protocol，实现者按能力组合。

优势：
- 远程 runtime 只实现 CommandRunner，不需要 stub FileSystem
- 本地 runtime 组合实现全部 3 个
- 未来新能力（如 DatabaseRunner）只需新增协议，不改已有协议
"""

@runtime_checkable
class CommandRunner(Protocol):
    """命令执行能力。所有执行环境都必须实现。"""

    async def run_command(
        self, command: str, *, cwd: str = ".", timeout: float = 120,
        env: Mapping[str, str] | None = None,
    ) -> ExecuteResult: ...

    def run_command_stream(
        self, command: str, *, cwd: str = ".", timeout: float = 120,
        env: Mapping[str, str] | None = None,
    ) -> AsyncIterator[ExecChunk]: ...

    async def run_background(
        self, command: str, *, cwd: str = ".", task_id: str | None = None,
    ) -> str: ...

    async def get_background_status(self, task_id: str) -> dict | None: ...
    async def stop_background(self, task_id: str) -> str: ...

    @property
    def workspace_root(self) -> Path: ...


@runtime_checkable
class FileSystem(Protocol):
    """文件系统能力。本地/Docker 实现，远程可能不实现。"""

    async def read_file(self, path: str, *, offset: int = 0, limit: int | None = None) -> ReadResult: ...
    async def write_file(self, path: str, content: str) -> WriteResult: ...
    async def edit_file(self, path: str, old: str, new: str) -> EditResult: ...
    async def list_directory(self, path: str = ".") -> list[LsEntry]: ...
    async def grep(self, pattern: str, *, path: str = ".", include: str | None = None) -> list[GrepMatch]: ...


@runtime_checkable
class SkillRunner(Protocol):
    """Skill 工具执行能力。通过 langchain_runner 子进程执行。"""

    async def run_skill_tool(
        self, skill_dir: Path, tool_name: str, arguments: dict,
        *, injections: dict | None = None,
    ) -> ToolResult: ...
```

### 4. HistoryStore 协议 (core/protocols/history.py)

```python
"""会话历史纯存储协议。

Review 修正：
- 移除 build_llm_context / build_ui_context / infer_mode（产品语义，移到 host/sessions/context.py）
- 所有读 API 显式传 branch_tip，不依赖可变 leaf_id
- 这是纯存储协议，只负责 append/read/branch
"""

class CheckpointGranularity(str, Enum):
    USER_MESSAGE = "user_message"
    TOOL_CALL = "tool_call"
    ANY = "any"


class HistoryStore(Protocol):
    """Immutable append-only log + branch。

    不包含：
    - LLM 上下文构建 → host/sessions/context.py ContextBuilder
    - UI 投影构建 → host/projections/builder.py ProjectionBuilder
    - mode 推断 → host/sessions/modes.py ModeManager
    - marker 扫描 → host/sessions/context.py
    """

    def append(self, entry: Entry) -> str:
        """追加 entry，返回生成的 ID。"""
        ...

    def entries(self, *, branch_tip: str | None = None) -> list[HistoryEntry]:
        """读取指定分支的所有条目。branch_tip=None 使用最新分支。"""
        ...

    def list_checkpoints(
        self, *, granularity: CheckpointGranularity = CheckpointGranularity.USER_MESSAGE,
        branch_tip: str | None = None,
    ) -> list[dict[str, Any]]:
        """列出检查点。"""
        ...

    def checkout(self, checkpoint_id: str, position: str) -> dict[str, Any]:
        """分叉到指定检查点，返回新分支信息。"""
        ...

    def get_pending_tool_calls(self, *, branch_tip: str | None = None) -> list[tuple[str, dict]]:
        ...

    @property
    def branches(self) -> list[str]:
        """列出所有分支的 tip ID。"""
        ...

    @property
    def active_branch(self) -> str | None:
        """当前活跃分支的 tip ID。"""
        ...
```

### 5. LLMClient 协议 (core/protocols/llm.py)

```python
"""LLM 调用协议。

Review 修正：
- 去掉 set_model / set_thinking 可变 setter（多 session 并发会互相污染）
- 改为 per-request 配置通过 LLMRequestConfig 传入
- 移除 session_id/session_path/session_name 等 tracing 字段（宿主关注点，不属于核心协议）
- LLMClient 是无状态的，可安全共享
"""

class LLMClient(Protocol):

    async def complete(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        config: LLMRequestConfig | None = None,     # per-request 配置覆盖
        on_delta: Callable | None = None,
        on_reasoning_delta: Callable | None = None,
        on_tool_call_created: Callable | None = None,
    ) -> dict[str, Any]: ...

    def prepare_history(self, messages: list[dict], *, config: LLMRequestConfig | None = None) -> list[dict]:
        """准备历史消息（reasoning replay、图片兼容等）。"""
        ...

    @property
    def default_model(self) -> str: ...
```

### 6. Runtime Loop (core/runtime/loop.py)

```python
"""Agent 主循环：core 中唯一的"活"代码。

所有依赖通过参数注入，loop 本身是纯函数。
不知道 SQLite、JSONL、Docker、HTTP——只知道协议。

关键设计决策：
- call_tool 参数接收的 tool_name 是全局唯一名（由 ToolRegistry 在外部 resolve 后传入）
- ModePolicy 在 host 层定义，通过 allowed_tools / pause_on_tools 集合传入 loop
- tool_approval 可选注入，None = 不审批
"""

async def agent_loop(
    *,
    llm: LLMClient,
    llm_config: LLMRequestConfig | None,    # per-session 模型配置
    system_prompt: str,
    history: list[dict[str, Any]],
    tool_specs: list[dict[str, Any]],        # LLM 格式的工具定义
    call_tool: Callable,                      # ToolRegistry.call_tool 的引用
    resolve_tool_name: Callable[[str], str | None],  # LLM 返回名 → 全局唯一名
    context: ToolCallContext,
    # ── 行为控制（由 host 层的 ModePolicy 决定，传入具体值） ──
    allowed_tools: set[str] | None = None,    # None = 全部允许
    pause_on_tools: set[str] | None = None,
    max_turns: int = 30,
    # ── 可选扩展点 ──
    tool_approval: ToolApproval | None = None,
    hook_runner: HookRunner | None = None,
    event_handler: EventHandler | None = None,
    on_entry: Callable[[Entry], None] | None = None,  # 每条 entry 的回调（持久化用）
) -> AgentLoopResult:
    ...


@dataclass
class AgentLoopResult:
    output: str
    turns_used: int
    pause_tool: dict | None = None
    finish_reason: str = "completed"
```

注意：`ModePolicy` 不进入 core。core 的 `agent_loop` 接收的是具体的行为参数（`allowed_tools`、`pause_on_tools`、`max_turns`），由 host 层的 `ModeManager` 从 `ModePolicy` 解析后传入。这样 core 不需要知道"什么是 planning mode"。

---

## ModePolicy（host 层，非 core）

```python
"""host/sessions/modes.py

ModePolicy 是 host 层的产品概念，不进入 core 协议。
core 的 agent_loop 只接收具体行为参数。
"""

@dataclass
class ModePolicy:
    """模式策略。Planning/Executing 差异的完整表达。"""

    # ── Prompt ──
    prompt_layers: list[PromptLayer] = field(default_factory=list)

    # ── Tools ──
    allowed_providers: set[str] | None = None
    disallowed_tools: set[str] | None = None

    # ── Behavior ──
    pause_on_tools: set[str] | None = None
    max_turns: int | None = None
    require_exit_tool: bool = False

    # ── Transitions ──
    on_enter: Callable | None = None
    on_exit: Callable | None = None


class ModeManager:
    """管理 session 的当前模式，解析 ModePolicy 为 agent_loop 参数。"""

    def get_mode(self, history: HistoryStore, branch_tip: str | None = None) -> str:
        """从历史推断当前模式。"""
        ...

    def get_policy(self, mode: str) -> ModePolicy:
        ...

    def resolve_loop_params(self, policy: ModePolicy, tool_registry: ToolRegistry) -> dict:
        """将 ModePolicy 解析为 agent_loop 接受的具体参数。

        返回 {allowed_tools, pause_on_tools, max_turns, prompt_layers}
        """
        ...
```

---

## ContextBuilder（host 层，从 HistoryStore 协议中抽出的产品逻辑）

```python
"""host/sessions/context.py

Review 修正：原 HistoryStore 协议包含 build_llm_context / build_ui_context / infer_mode，
这些是产品语义，不属于存储协议。移到这里作为 host 层的 helper。
"""

class ContextBuilder:
    """从 HistoryStore 构建各种上下文。

    所有方法都显式接收 branch_tip，不依赖可变 leaf_id。
    """

    def __init__(self, store: HistoryStore) -> None:
        self._store = store

    def build_llm_context(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        """构建 LLM API 所需的消息列表。"""
        entries = self._store.entries(branch_tip=branch_tip)
        # 过滤 LLM_CONTEXT_KINDS，解析大文件引用，清理 system-reminder
        ...

    def has_marker(self, marker: str, *, branch_tip: str | None = None) -> bool:
        ...

    def scan_markers(self, markers: list[str], *, branch_tip: str | None = None) -> dict[str, bool]:
        ...
```

---

## Projection 设计

### 一致性承诺

```
流式通道：实时构建 TurnProjection，包含中间状态（thinking、pending tool cards）
历史通道：从持久化的 entries 重建 TurnProjection，只包含最终状态

两个通道产出结构相同的 TurnProjection，但内容粒度不同：
- 流式：blocks 包含 thinking 块、tool_call status=pending/running
- 历史：blocks 只包含最终 text、tool_call status=completed/error
- 刷新页面 = 历史通道重建，会丢失 thinking 和 pending 中间态（这是预期行为）
```

### TurnProjection

```python
"""host/projections/types.py"""

@dataclass
class TurnProjection:
    """单轮对话的投影。web 和 tui 都渲染此结构。"""
    id: str
    sequence: int                        # 全局递增序号，用于乱序检测
    turn_id: str                         # 本轮唯一 ID
    loop_id: str                         # "root" 或 sub-agent ID
    role: str                            # "user" | "assistant"
    status: str                          # "streaming" | "completed" | "interrupted"
    blocks: list[ContentBlock] = field(default_factory=list)
    tool_calls: dict[str, ToolCallProjection] = field(default_factory=dict)
    model: str | None = None
    usage: dict[str, int] | None = None
    duration_ms: int | None = None


@dataclass
class ContentBlock:
    type: str
    # "text" | "thinking" | "tool_use" | "tool_result"
    # | "planning_enter" | "planning_exit" | "plan_status"
    content: str
    tool_call_id: str | None = None
    tool_name: str | None = None
    display_name: str | None = None


@dataclass
class ToolCallProjection:
    id: str
    tool_name: str
    display_name: str
    arguments: dict[str, Any]
    status: str                          # "pending" | "running" | "completed" | "error"
    result: str | None = None


@dataclass
class PatchEnvelope:
    """投影增量更新的信封，包含序号用于乱序检测。"""
    sequence: int
    turn_id: str
    loop_id: str
    patch_type: str                      # "block_append" | "tool_status" | "status_change" | ...
    data: dict[str, Any]
```

### Socket.IO 事件

```python
# 重构后（带序号和归属的投影事件）：
"turn:start"   → TurnProjection       # 新 turn 开始
"turn:patch"   → PatchEnvelope        # 增量更新（带 sequence + turn_id + loop_id）
"turn:end"     → TurnProjection       # turn 完成（最终快照）

# 前端收到 patch 后：
# 1. 检查 sequence 是否连续，不连续则请求全量快照
# 2. 按 turn_id + loop_id 路由到正确的 turn
# 3. 应用增量
```

### ProjectionBuilder

```python
"""host/projections/builder.py

所有 UI 客户端（web/tui）的唯一数据源。
不再有 build_ui_context() 第二通道。
"""

class ProjectionBuilder:
    """将运行时事件流转换为 TurnProjection。"""

    def __init__(self) -> None:
        self._turns: dict[str, TurnProjection] = {}  # turn_id → projection
        self._sequence: int = 0

    def on_event(self, event: Event) -> PatchEnvelope | TurnProjection | None:
        """处理运行时事件，返回增量 patch 或新 turn。"""
        ...

    @staticmethod
    def from_history(store: HistoryStore, *, branch_tip: str | None = None) -> list[TurnProjection]:
        """从历史记录重建投影（REST 历史加载 + 重连恢复）。

        只重建最终状态，不包含 thinking/pending 中间态。
        """
        ...
```

---

## ToolRegistry + 命名空间

```python
"""host/tool_host/registry.py

工具名统一为全局唯一名。agent_loop 内部、ModePolicy、ToolApproval
全部使用全局唯一名，不存在 name/llm_name 双轨歧义。

转换只发生在两个边界点：
1. 发给 LLM 时：ToolRegistry.to_llm_schema() 转为 LLM 格式
2. LLM 返回时：ToolRegistry.resolve_from_llm() 转回全局唯一名
"""

class ToolRegistry:
    def register(self, provider: ToolProvider) -> None:
        """注册并检测冲突。"""
        ...

    def to_llm_schema(self, *, include_providers: set[str] | None = None) -> list[dict]:
        """生成 LLM API 格式工具列表。内置工具去前缀，外部保留。"""
        ...

    def resolve_from_llm(self, llm_tool_name: str) -> str | None:
        """LLM 返回名 → 全局唯一名。agent_loop 入口调用一次。"""
        ...

    async def call_tool(self, tool_name: str, arguments: dict, *, context: ToolCallContext) -> ToolResult:
        """按全局唯一名分发。"""
        ...
```

---

## PromptBuilder (host/orchestrator/prompt.py)

```python
class PromptBuilder:
    """分层 prompt 构建管道。

    优先级（越小越靠前）：
        10  base_prompt      (角色定义)           ── cacheable
        20  tool_guidance    (工具使用指引)        ── cacheable
        30  skills           (可用技能列表)        ── session 内稳定
        40  memory           (用户记忆)
        50  mode_constraint  (模式约束)           ── transient
        60  date_reminder    (日期)              ── transient
        70  auto_search      (skill 搜索结果)     ── transient
    """
    ...
```

```mermaid
graph TB
    subgraph "PromptBuilder 管道"
        direction TB
        L1["① base_prompt (P=10, cacheable)"]
        L2["② tool_guidance (P=20, cacheable)"]
        L3["③ skills (P=30)"]
        L4["④ memory (P=40)"]
        L5["⑤ mode_constraint (P=50, transient)"]
        L6["⑥ date_reminder (P=60, transient)"]
        L7["⑦ auto_search (P=70, transient)"]
        L1 --> L2 --> L3 --> L4
        L5 --> L6 --> L7
    end

    L1 & L2 & L3 & L4 --> SP[system_prompt]
    L5 & L6 & L7 --> UI[user_message_injections]
    SP --> |"前 N 字符稳定"| CC[API prompt cache 边界]

    style L1 fill:#c8e6c9
    style L2 fill:#c8e6c9
    style L5 fill:#ffecb3
    style L6 fill:#ffecb3
    style L7 fill:#ffecb3
```

---

## Skill 渐进式发现

```mermaid
sequenceDiagram
    participant U as 用户
    participant CO as ChatOrchestrator
    participant PB as PromptBuilder
    participant SR as SkillRegistry
    participant A as AgentLoop
    participant STP as SkillToolProvider

    U->>CO: "如何调试Python代码？"
    CO->>SR: auto_search("如何调试Python代码")
    SR-->>CO: [remote skills]
    CO->>PB: add_transient("auto_search", reminder)
    CO->>A: 执行 agent loop

    A->>STP: SearchSkills("Python调试")
    STP->>SR: search(query)
    SR-->>STP: [匹配 skills]

    A->>STP: GetSkillContent("调试Python代码")
    Note over SR: 下载到 .agent/skills/

    A->>STP: ListSkillTools("调试Python代码")

    A->>STP: RunSkillTool(skill_id, tool_name, args)
    STP->>SR: run_skill_tool via SkillRunner
    SR-->>STP: ToolResult

    A-->>CO: 最终输出
    CO-->>U: 回复
```

---

## 工具接入路径总结

```mermaid
graph LR
    subgraph ToolRegistry
        direction TB
        BP["BashToolProvider<br/>(Bash, BgBash)"]
        FP["FileToolProvider<br/>(Read, Write, Edit, Ls, Grep)"]
        BIP["BuiltinToolProvider<br/>(AskUserQuestion, Artifact, ExitPlanMode)"]

        subgraph SkillToolProvider
            SS[SearchSkills]
            GS[GetSkillContent]
            LS[ListSkillTools]
            RS[RunSkillTool]
        end

        subgraph "RemoteToolProvider (未来)"
            MCP["mcp:server:tool"]
            OA["http:api:endpoint"]
            LC["langchain:skill:tool"]
        end

        FKP[ForkToolProvider]
    end

    BP --> CR[CommandRunner]
    FP --> FS[FileSystem]
    RS --> SKR[SkillRunner]

    CR --> SBM[SandboxManager]
    CR --> BGM[BackgroundManager]

    MCP --> SRV[skill_registry 服务]
    OA --> SRV
    LC --> SRV

    style SkillToolProvider fill:#e8f5e9
    style RemoteToolProvider fill:#fff3e0
```

---

## 后台 Agent 与前端最小化

### 后台 Agent

```
                    ┌─── Web (SocketBridge → ProjectionBuilder → Socket.IO)
                    │
ChatOrchestrator ───┤─── TUI (ProjectionBuilder → Textual widgets)
                    │
                    └─── Background (NullEventHandler / 日志)
```

- `ChatOrchestrator` 不依赖任何 UI 层，只通过 `EventHandler` 推送事件
- Session 状态通过 `SessionManager` 持久化，任何客户端可重连查看
- 后台 agent 的结果通过 REST API 查询（`ProjectionBuilder.from_history()`）
- TUI 和 web 消费相同的 `TurnProjection`，不存在第二套 UI 语义载体

### 前端职责边界

```
前端负责：                      后端负责：
  - 渲染 TurnProjection           - Prompt 构建
  - 展示 ToolCallProjection       - 工具执行 + 结果格式化
  - 模型/思考 UI 控件             - Provider 差异处理（per-request 配置）
  - 技能列表渲染                   - 技能搜索和加载
  - 计划可视化渲染                 - 计划解析和进度追踪（planning ContentBlock）
  - 文件树渲染                     - 文件操作
  - UI 交互态                      - 所有业务逻辑
```

---

## LLM 运行时切换

```mermaid
sequenceDiagram
    participant UI as 前端
    participant CO as ChatOrchestrator
    participant SM as SessionManager
    participant LLC as LLMClient

    UI->>CO: chat(session_id, message, model="qwen-72b", thinking=false)
    CO->>SM: get_session_config(session_id)
    SM-->>CO: SessionConfig(default_model=..., ...)
    Note over CO: 构建 LLMRequestConfig<br/>model=用户选择 > session配置 > 全局默认
    CO->>LLC: complete(messages, config=LLMRequestConfig(...))
    Note over LLC: 无状态，根据 config 选择<br/>provider 规则和请求参数
    LLC-->>CO: response
```

LLMClient 是**无状态**的。模型/思考模式切换通过 `LLMRequestConfig` 在每次请求时传入，不存在跨 session 污染。

---

## 迁移策略

一次性重构，按依赖方向从底向上。协议标记为 **provisional**，阶段 5 验证后 freeze。

**硬规则：每个阶段完成时，该阶段涉及的所有协议和实现必须有对应的单元测试，否则不进入下一阶段。**

### 阶段 1：core 内核（provisional 协议）

1. 创建 `core/runtime/` 和 `core/protocols/`
2. 定义协议：`ToolProvider`、`ToolApproval`、`CommandRunner`/`FileSystem`/`SkillRunner`、`HistoryStore`（纯存储）、`LLMClient`（无状态）
3. 将 `agent_loop` 改写为纯函数
4. 保留 `events.py`、`hooks.py`

**阶段 1 测试要求：**
- `agent_loop` 用 mock LLMClient + mock call_tool 验证：正常完成、max_turns 停止、pause 工具暂停、CancelledError 中断、ToolApproval deny/ask_user
- 协议类型的序列化/反序列化

### 阶段 2：host 宿主能力层

5. 创建 `host/` 包和目录结构
6. 实现 `LocalExecutionRuntime`（组合 SandboxManager + BackgroundManager + langchain_runner，实现 CommandRunner + FileSystem + SkillRunner）
7. 实现 `JsonlHistoryStore`（纯存储）+ `ContextBuilder` + `ModeManager`
8. 实现 `LLMClient`（无状态，包装 llm.py + openai_compat.py）
9. 迁移 `SkillRegistry`、`McpRegistry`、`MemoryStore`

**阶段 2 测试要求：**
- `JsonlHistoryStore`：append、entries、checkout、branch 分叉、checkpoint 粒度
- `ContextBuilder`：build_llm_context 过滤逻辑、marker 扫描
- `ModeManager`：mode 推断、ModePolicy → loop 参数解析
- `LLMClient`：provider 兼容规则（已有部分测试）、prepare_history reasoning replay、per-request config 覆盖
- `SkillRegistry`：search、resolve_skill 三级解析、auto_search 触发条件

### 阶段 3：tool host

10. 将 `tools.py` 拆为独立 `ToolProvider` 实现
11. 创建 `LangChainToolAdapter`
12. 创建 `ToolRegistry`（统一命名空间、冲突检测、LLM 名称转换）
13. 迁移 `ForkToolProvider`

**阶段 3 测试要求：**
- `ToolRegistry`：注册/注销、命名空间冲突检测、to_llm_schema 内置去前缀 + 外部保留、resolve_from_llm 正反向查找
- 各 `ToolProvider`：mock CommandRunner/FileSystem，验证参数转换和错误处理
- `LangChainToolAdapter`：mock SkillRunner，验证 schema 提取和调用转发

### 阶段 4：orchestrator + prompt

14. 创建 `PromptBuilder`
15. 创建 `ChatOrchestrator`
16. `host/engine.py` 作为装配入口

**阶段 4 测试要求：**
- `PromptBuilder`：层优先级排序、cacheable/transient 分离、stable_prefix_length 计算、空内容跳过
- `ChatOrchestrator`：mock 所有 services，验证完整编排流程（history 加载 → prompt 构建 → tool 选择 → agent_loop 调用 → 结果返回）
- per-session stop 和 CancelledError 传播

### 阶段 5：projection + 前端（验证并 freeze 协议）

17. 创建 `ProjectionBuilder` + `TurnProjection`（含 planning 语义、PatchEnvelope 序号）
18. 重构 `SocketBridge` 推送投影事件
19. 重构前端 store（web + tui 都消费 `TurnProjection`）
20. REST 历史 API 返回 `TurnProjection` 列表
21. **验证完毕后 freeze core 协议**（移除 provisional 标记）

**阶段 5 测试要求：**
- `ProjectionBuilder.on_event`：喂事件序列，验证 TurnProjection 输出（text delta 累积、tool_call 状态流转、planning block 生成、sequence 递增）
- `ProjectionBuilder.from_history`：从 mock HistoryStore 重建，验证最终状态正确
- **一致性测试**：同一组操作分别走流式通道和历史通道，验证最终 TurnProjection 的 blocks/tool_calls 结构一致（中间态除外）
- PatchEnvelope 序号连续性

### 阶段 6：清理

22. 删除旧 core 中的 `engine.py`、`tools.py`、`session.py`
23. 更新 tui 层
24. 运行全量测试，确保无回归

---

## Use-Case Checklist

### 工具系统

| 需求 | 满足方式 |
|------|----------|
| 添加新工具简单 | 实现 ToolProvider 协议，注册到 ToolRegistry |
| 工具重名解决 | 全局唯一名 `provider:tool_name`，注册时检测冲突 |
| 工具 display_name 中文 | ToolSpec.display_name 字段 |
| 接入 LangChain 历史工具 | LangChainToolAdapter，保留 langchain_runner 子进程 |
| 接入 MCP 工具 | RemoteToolProvider 通过 skill_registry HTTP 代理 |
| 接入 HTTP/OpenAPI 工具 | 同上，skill_registry 已有 OpenAPIProvider |
| 接入 CLI 工具 | 通过 CommandRunner.run_command 执行 |
| 接入数据库连接工具 | RemoteToolProvider 代理 skill_registry 的 DB adapter |

### Skill 系统

| 需求 | 满足方式 |
|------|----------|
| 渐进式发现 | SkillRegistry.auto_search + SearchSkills/GetSkillContent/ListSkillTools/RunSkillTool |
| 三级解析 (session→builtin→remote) | SkillRegistry.resolve_skill |
| skill_registry 保持独立服务 | 通过 HTTP 调用，不合并 |

### Prompt 构建

| 需求 | 满足方式 |
|------|----------|
| 集中管理散落的 prompt 逻辑 | PromptBuilder 管道，7 层优先级 |
| API prompt caching | PromptLayer.cacheable + stable_prefix_length |
| 不同模式的 prompt 差异 | ModePolicy.prompt_layers（host 层） |
| transient 注入不持久化 | PromptLayer.transient |

### LLM 层

| 需求 | 满足方式 |
|------|----------|
| 运行时切换模型 | LLMRequestConfig.model per-request 传入，无跨 session 污染 |
| 运行时开关思考模式 | LLMRequestConfig.enable_thinking per-request 传入 |
| 不同 provider 思考字段差异 | LLMClient 实现层封装 OpenAICompat 规则 |
| reasoning replay 差异 | LLMClient.prepare_history() |

### 执行环境

| 需求 | 满足方式 |
|------|----------|
| 本地执行 | LocalExecutionRuntime 实现 CommandRunner + FileSystem + SkillRunner |
| Docker 沙盒 | DockerExecutionRuntime 实现 CommandRunner + FileSystem |
| 远程沙盒（未来） | 只需实现 CommandRunner，不需要 stub FileSystem |
| 用户个人电脑（未来） | 新增 RemoteCommandRunner 实现 |
| 统一执行面 | 按能力组合，而非单一 God Interface |
| Background 工具执行 | CommandRunner.run_background / stop_background |

### 前端

| 需求 | 满足方式 |
|------|----------|
| 前端只做展示 | TurnProjection 是唯一数据源（web + tui） |
| 流式/历史一致性 | 结构相同，粒度不同（流式含中间态，历史只含最终态） |
| 前端不重建运行时语义 | 投影事件带 sequence + turn_id + loop_id，前端只应用 patch |
| Planning UI | ContentBlock 包含 planning_enter/planning_exit/plan_status 类型 |

### 运行时控制

| 需求 | 满足方式 |
|------|----------|
| 随时 stop 中断 | ChatOrchestrator per-session task，`stop(session_id)` 取消 |
| 后台 Agent（纯 server） | ChatOrchestrator + NullEventHandler，不依赖 UI |
| 从任意状态分叉/rewind | HistoryStore 纯存储 + CheckpointGranularity + 显式 branch_tip |
| Plan 模式完整保留 | ModePolicy + PlanningToolProvider + ExitPlanMode（host 层） |
| LLM 风险校验（未来） | ToolApproval 协议，HookBased / LLMClassifier / Composite 实现 |
| Windows 适配 | 协议层跨平台，host 实现层注意 shell 选择和路径处理 |

---

## 风险与缓解

| 风险 | 缓解措施 |
|------|----------|
| host 层膨胀 | 按领域组织（tool_host/sessions/execution/llm/skills/projections），职责清晰 |
| agent_loop 纯函数化复杂 | 分两步：先换参数签名（注入协议），再逐步内化逻辑 |
| Projection 前端改造量大 | 先做 ProjectionBuilder，两个通道可并行运行过渡 |
| provisional 协议反复修改 | 控制修改范围：只允许添加 Optional 字段，不允许删除或改变已有字段语义 |
| 3 个 capability protocol 带来 isinstance 检查 | host 层用 `@runtime_checkable` + 组合类消除检查 |
| LangChain 兼容性 | langchain_runner.py 子进程模式完整保留 |
| Windows shell 差异 | LLM 生成的命令天然是字符串，shell 选择在 SandboxProvider 内部处理 |

---

## Adversarial Review 修订记录

以下修订基于 Codex 三视角对抗审查（Skeptic / Architect / Minimalist）的发现：

| # | 发现 | 修订 |
|---|------|------|
| 1 | core 协议过重（三方共识） | HistoryStore 精简为纯存储，build_llm_context/infer_mode 移到 host/sessions/context.py |
| 2 | ExecutionRuntime 是 God Interface | 拆为 CommandRunner + FileSystem + SkillRunner 三个 capability protocol |
| 3 | LLMClient 可变共享状态 | 去掉 set_model/set_thinking，改为 per-request LLMRequestConfig |
| 4 | Projection 缺序号和归属 | TurnProjection 增加 sequence/turn_id/loop_id，PatchEnvelope 带序号 |
| 5 | from_history 无法重建中间态 | 明确：历史只重建最终状态，流式含中间态（thinking/pending），这是预期行为 |
| 6 | branch_tip 缺失 | 所有 HistoryStore 读 API 显式接收 branch_tip |
| 7 | name/llm_name 双轨歧义 | 统一为全局唯一名，转换只在 ToolRegistry 两个边界方法 |
| 8 | 两套 UI 语义载体 | 移除 build_ui_context，TUI 也消费 ProjectionBuilder |
| 9 | TurnProjection 缺 planning 语义 | ContentBlock.type 扩展 planning_enter/planning_exit/plan_status |
| 10 | 迁移顺序先冻结后验证 | 协议标记 provisional，阶段 5 验证后 freeze |
| 11 | ModePolicy 不属于 core | ModePolicy 移到 host/sessions/modes.py，core 只接收具体行为参数 |
