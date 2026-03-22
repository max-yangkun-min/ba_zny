# 技术设计：TUI 子智能体颜色区分

## 架构概览

在现有事件流中，几乎所有事件的 `payload` 已携带 `loop_name` 字段（root 为 `"root"`，fork 为 `"{skill_id}:{hash}"`）。本方案的核心变更有两层：

1. **Core 层微调**：为缺失 `loop_name` 的事件补全字段（`llm:content:done`、`skill:start`、`skill:end`）
2. **TUI 层重构**：将全局单路渲染状态改为 per-loop_name 分桶状态，并基于颜色映射着色

```mermaid
graph TB
    subgraph Core["Core 层（微调）"]
        E1["skill:start/end<br/>+loop_name"]
        E2["llm:content:done<br/>+loop_name"]
    end
    subgraph TUI["TUI 层"]
        CM[LoopColorMap<br/>loop_name → color]
        LS[LoopState<br/>per-loop 渲染状态]
        W1[SystemNotice]
        W2[ToolCallBlock]
        W3[AssistantMessage]
    end
    E1 --> CM
    E2 --> LS
    CM --> W1 & W2 & W3
    LS --> W2 & W3
```

## 修改文件清单

| 文件 | 改动 |
|------|------|
| `core/src/blade_agent/core/executor/agent_loop.py` | `llm:content:done` 补全 `loop_name` |
| `core/src/blade_agent/core/executor/fork.py` | `skill:start`/`skill:end` 补全 `loop_name` |
| `tui/src/blade_agent/tui/event_bridge.py` | 新增 `LoopColorMap` 类 |
| `tui/src/blade_agent/tui/widgets/messages.py` | widget 增加可选 `color` 参数 |
| `tui/src/blade_agent/tui/app.py` | 引入 per-loop 渲染状态，事件处理中查询颜色 |

## 详细设计

### 1. Core 层补全 loop_name

**agent_loop.py** — `llm:content:done` 补全：
```python
# 现有（第 267 行）
emit(event_handler, "llm:content:done", session_id, stream_id=stream_id)
# 改为
emit(event_handler, "llm:content:done", session_id, stream_id=stream_id, loop_name=loop_name)
```

**fork.py** — `skill:start`/`skill:end` 补全 `loop_name`：
```python
# skill:start（第 169 行）
emit(event_handler, "skill:start", session_id, skill_id=skill_id, task=task, loop_name=fork_loop_name)

# skill:end（成功，第 316-322 行）
emit(event_handler, "skill:end", session_id, skill_id=skill_id, ok=True,
     duration_ms=duration_ms, loop_name=fork_loop_name)

# skill:end（失败，第 327-334 行）
emit(event_handler, "skill:end", session_id, skill_id=skill_id, ok=False,
     duration_ms=duration_ms, error=str(e), loop_name=fork_loop_name)
```

### 2. LoopColorMap（event_bridge.py）

```python
AGENT_COLORS = [
    "#5b9bd5",  # 蓝
    "#70ad47",  # 绿
    "#ffc000",  # 黄
    "#b07cc6",  # 紫
    "#ed7d31",  # 橙
    "#4ec9b0",  # 青
    "#ff6b81",  # 粉
    "#9acd32",  # 黄绿
]

ROOT_LOOP_NAMES = frozenset({"root", "agent", ""})


class LoopColorMap:
    """为非 root 的 loop_name 分配颜色，同一 loop_name 始终返回同一颜色。"""

    def __init__(self) -> None:
        self._map: dict[str, str] = {}
        self._next_idx: int = 0

    def get(self, loop_name: str) -> str | None:
        """返回颜色 hex，root agent 返回 None。"""
        if loop_name in ROOT_LOOP_NAMES:
            return None
        if loop_name not in self._map:
            self._map[loop_name] = AGENT_COLORS[self._next_idx % len(AGENT_COLORS)]
            self._next_idx += 1
        return self._map[loop_name]
```

**设计决策**：
- `ROOT_LOOP_NAMES` 包含 `"root"`、`"agent"`、`""` 三种形式。当前代码中 engine.py 使用 `"root"`，agent_loop.py 默认参数是 `"agent"`。两者都表示 root agent，需要都兼容。空字符串作为防御性兜底
- 移除了原设计中的 `get_by_skill_id()` 前缀匹配——现在 `skill:end` 直接携带 `loop_name`，无需推断

### 3. Per-loop 渲染状态（app.py）

**核心改动**：将 `_current_assistant_msg`、`_stream_buffer`、`_current_tool_blocks`、`_tool_call_index`、`_current_thinking_block` 从全局单份改为按 `loop_name` 分桶。

```python
@dataclass
class _LoopRenderState:
    """单个 loop（agent/fork）的渲染状态。"""
    assistant_msg: AssistantMessage | None = None
    stream_buffer: str = ""
    thinking_block: ThinkingBlock | None = None
    tool_blocks: dict[str, ToolCallBlock] = field(default_factory=dict)
    tool_call_index: dict[int, ToolCallBlock] = field(default_factory=dict)
    last_flush_time: float = 0.0
    flush_pending: bool = False
```

在 `AgentApp.__init__` 中：
```python
self._loop_colors = LoopColorMap()
self._loop_states: dict[str, _LoopRenderState] = {}  # loop_name -> state
self._active_loop: str = "root"  # 当前活跃的 loop（用于没有 loop_name 的事件兜底）
```

辅助方法：
```python
def _get_loop_state(self, loop_name: str) -> _LoopRenderState:
    if loop_name not in self._loop_states:
        self._loop_states[loop_name] = _LoopRenderState()
    return self._loop_states[loop_name]
```

**事件处理中提取 loop_name**：每个事件分支从 `p.get("loop_name", self._active_loop)` 获取 loop_name，然后操作对应的 `_LoopRenderState`。

**_finalize_assistant_message 改造**：
```python
def _finalize_loop_state(self, loop_name: str) -> None:
    """Finalize 指定 loop 的渲染状态。"""
    state = self._loop_states.get(loop_name)
    if not state:
        return
    # flush reasoning
    if state.thinking_block:
        state.thinking_block.finalize()
        state.thinking_block = None
    # flush stream
    if state.stream_buffer:
        self._flush_loop_buffer(loop_name)
    # finalize assistant msg
    if state.assistant_msg:
        state.assistant_msg.finalize()
        state.assistant_msg = None
    state.tool_blocks.clear()
    state.stream_buffer = ""

def _finalize_all_loop_states(self) -> None:
    """Finalize 所有 loop 的渲染状态（用于 chat:end）。"""
    for loop_name in list(self._loop_states):
        self._finalize_loop_state(loop_name)
    self._loop_states.clear()
```

### 4. Widget 改动（messages.py）

三个 widget 增加可选 `color` 参数：

**SystemNotice** — 通过内联 `styles.color` 覆盖 CSS 默认色：
```python
def __init__(self, text: str, severity: str = "info", color: str | None = None) -> None:
    super().__init__(text)
    if color:
        self.styles.color = color
    elif severity == "error":
        self.add_class("error")
    elif severity == "success":
        self.add_class("success")
```

**ToolCallBlock** — 通过 Collapsible 已有的 `self._title` 属性着色（`self._title` 在 ThinkingBlock 中已被使用，是稳定 API）：
```python
def __init__(self, tool_name: str, args_summary: str = "", color: str | None = None) -> None:
    # ... 现有逻辑 ...
    self._color = color

def on_mount(self) -> None:
    if self._color:
        self._title.styles.color = self._color
```

**AssistantMessage** — 对 Markdown 容器着色：
```python
def __init__(self, color: str | None = None) -> None:
    super().__init__("")
    self._buffer = ""
    self._color = color

def on_mount(self) -> None:
    if self._color:
        self.styles.color = self._color
```

### 5. 事件处理改动示例（app.py）

**loop:turn**：
```python
elif ev_type == "loop:turn":
    loop_name = p.get("loop_name", "root")
    self._finalize_loop_state(self._active_loop)
    self._active_loop = loop_name
    turn = p.get("turn", 0)
    color = self._loop_colors.get(loop_name)
    self._add_notice(f"--- {loop_name}:{turn} ---", color=color)
```

**llm:tool_call:created**：
```python
elif ev_type == "llm:tool_call:created":
    loop_name = p.get("loop_name", self._active_loop)
    state = self._get_loop_state(loop_name)
    color = self._loop_colors.get(loop_name)
    self._flush_loop_buffer(loop_name)
    block = ToolCallBlock(display_name, color=color)
    index = p.get("index", 0)
    state.tool_call_index[index] = block
    state.tool_blocks[f"_idx_{index}"] = block
    # mount 到 chat_view ...
```

**llm:content:delta**：
```python
elif ev_type == "llm:content:delta":
    loop_name = p.get("loop_name", self._active_loop)
    color = self._loop_colors.get(loop_name)
    state = self._get_loop_state(loop_name)
    # flush reasoning if any for this loop
    if state.thinking_block:
        state.thinking_block.finalize()
        state.thinking_block = None
    state.stream_buffer += text
    # 节流刷新逻辑（per-loop）...
```

**skill:end**（子 agent 结束标记）：
```python
elif ev_type == "skill:end":
    loop_name = p.get("loop_name", "")
    self._finalize_loop_state(loop_name)
    name = p.get("skill_id", "")
    dur = _fmt_ms(p.get("duration_ms", 0))
    ok = p.get("ok")
    color = self._loop_colors.get(loop_name)
    result = "完成" if ok else "失败"
    self._add_notice(f"--- {loop_name} {result} ({dur}) ---", color=color)
    # 清理该 loop 的状态
    self._loop_states.pop(loop_name, None)
```

**chat:end**：
```python
elif ev_type == "chat:end":
    self._finalize_all_loop_states()
    # ... 现有逻辑 ...
```

### 6. _add_notice 签名更新

```python
def _add_notice(self, text: str, severity: str = "info", color: str | None = None) -> None:
    if self._chat_view:
        self._chat_view.mount(SystemNotice(text, severity, color=color))
        self._chat_view.auto_scroll_to_bottom()
```

### 7. 颜色选择依据

8 色板设计原则：
- 在终端常见暗色背景（#1e1e1e ~ #282c34）上对比度 ≥ 4.5:1
- 相邻颜色在色相上间隔 ≥ 40°，避免混淆
- 避免纯红（与 `$error` 冲突）和纯灰（与默认 `$text-muted` 冲突）

## Codex 审查问题处理

| # | 问题 | 处理方式 |
|---|------|---------|
| 1.1 | 同 skill 并发 fork，skill:end 无法唯一归属 | 在 core 的 skill:start/end 补全 loop_name |
| 1.2 | 交错流式输出串流到同一 AssistantMessage | 引入 per-loop `_LoopRenderState` |
| 1.3 | 并发工具调用 index 冲突 | `tool_call_index` 按 loop 分桶 |
| 2.1 | 依赖字符串前缀推断身份 | 改为 core 显式传递 loop_name |
| 2.2 | 单路状态机无法处理并发 | per-loop 分桶状态 |
| 2.3 | skill:end 格式与需求不一致 | 使用 loop_name 而非 skill_id |
| 3.1 | root/agent/"" 三种表达 | LoopColorMap 统一处理，不改 core 默认值 |
| 3.2 | CollapsibleTitle 内部 API | 改用 `self._title.styles.color` |
| 3.3 | stream_id 不唯一 | 本方案不依赖 stream_id，用 loop_name 分桶 |

## 测试策略

1. **单元测试**：`LoopColorMap` 的分配逻辑——root 返回 None、新 loop_name 分配新颜色、同 loop_name 返回同色、超出色板循环
2. **手动验证**：启动 TUI，使用包含多个并行 fork 的 prompt，观察：
   - 不同子 agent 的 turn 分隔线、工具调用、文本输出是否各自着色
   - 交错到达的事件是否正确归属到各自的 AssistantMessage
   - 子 agent 完成时是否显示彩色结束分隔线
