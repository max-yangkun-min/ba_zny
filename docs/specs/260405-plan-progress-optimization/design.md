# 技术设计文档

## 简介

优化 plan 进度更新机制，解决 LLM 因上下文不足导致的状态误判问题。核心策略：引入 `done_when` 验收标准、复用对话历史、基于 `workspace_changed` 元数据触发、子智能体共享 tracker、单 worker 队列并发控制。

## PR #313 三包架构重构对本方案的支撑

PR #313 将单体架构拆分为 core/host/server 三包分层。本次优化几乎每个需求都直接受益于这次重构：

| 本次需求 | 重构前（单体）的困难 | 重构后的优势 |
|---------|-------------------|------------|
| **复用对话历史** | agent_loop 嵌在 engine.py 1458 行巨型类中，conversation 是内部变量，外部无法访问 | agent_loop 是 core 层的纯函数，conversation 作为参数传入，可直接快照传给 tracker |
| **子智能体共享 tracker** | fork 逻辑在 tools.py 2484 行中，与其他工具混杂，穿透参数需要改动大量不相关代码 | ForkRequest 是独立 dataclass，fork 调用链清晰，只需在 ForkToolProvider 构造函数注入 tracker |
| **收窄触发范围** | 所有工具在同一个巨型 call_tool 方法中处理，无法区分工具类型 | 各 ToolProvider 独立注册，tool_result.metadata 已有 workspace_changed 语义，可直接复用 |
| **并发控制** | PlanProgressTracker 不存在，状态更新散落在 engine 各处 | tracker 是独立类（plan_progress.py），队列化改造只需改一个文件 |
| **状态转换校验** | plan 相关逻辑与 session/tool/llm 混在一起，难以加校验 | `_apply_updates()` 是独立方法，加校验逻辑不影响其他模块 |
| **Edit PLAN.yaml 校验** | Write 和 Edit 在同一个巨型函数中，条件分支复杂 | file_ops.py 的 Write/Edit 是清晰的独立分支，加校验调用只需几行 |
| **done_when 生成** | 规划 prompt 嵌在 engine 构造函数中，修改牵一发动全身 | PromptBuilder 独立模块，PLANNING_MODE_CONSTRAINT 是独立常量，修改无副作用 |

**总结：** 如果没有 PR #313 的架构重构，本次优化至少需要在 engine.py（1458行）和 tools.py（2484行）两个巨型文件中做大量交叉修改，极易引入回归 bug。重构后，每个改动点都在独立的、职责单一的模块中，改动面可控。

## 架构概览

```mermaid
graph TB
    subgraph "core 层（不修改 ToolCallContext）"
        AL[agent_loop 纯函数]
        TC[ToolCallContext]
    end

    subgraph "host 层（实现）"
        CO[ChatOrchestrator]
        PPT[PlanProgressTracker]
        FTP["ForkToolProvider<br/>(构造函数注入 tracker)"]
        SFA[spawn_fork_agent]
        FO[file_ops.py]
        PM[prompt.py]
    end

    CO -->|"创建 tracker + start()"| PPT
    CO -->|"plan_progress_tracker 参数"| AL
    AL -->|"schedule_update(conversation)"| PPT
    FTP -->|"ForkRequest.plan_progress_tracker"| SFA
    SFA -->|"plan_progress_tracker 参数"| AL
    PPT -->|"asyncio.Queue"| Worker[单 Worker]
    Worker -->|"同 loop 合并 + LLM 调用"| PLAN[PLAN.yaml]
    PM -->|"done_when 规范"| PLAN
    FO -->|"Edit 走校验"| PLAN
```

## 详细设计

### 1. `done_when` 验收标准字段

#### 1.1 数据结构

在 PLAN.yaml 的 step 节点增加可选 `done_when` 字段：

```yaml
steps:
  - id: "1"
    label: 收窄触发范围
    status: pending
    done_when:
      - plan tracker 仅在 workspace_changed 工具执行后触发
      - 移除"每 3 次非优先工具触发"逻辑
    children:
      - id: "1.1"
        label: 修改 should_trigger 方法
        status: pending
        done_when:
          - should_trigger 基于 workspace_changed 元数据判断
          - _other_tool_counter 逻辑已删除
```

#### 1.2 规划 prompt 修改

修改 `host/src/blade_agent/host/orchestrator/prompt.py` 的 `PLANNING_MODE_CONSTRAINT`：

- 在 steps 字段规范中增加 `done_when` 字段说明：`done_when: 可选字符串列表，叶子节点推荐填写 1-3 条可验证的验收标准`
- 在示例 YAML 中为叶子节点添加 `done_when` 示例
- 指导原则：每条标准应"可观察、可验证、偏结果"

#### 1.3 校验

- `validate_plan_yaml()`（tasks.py）：`done_when` 为可选字段，如果存在则校验为 `list[str]` 且每条非空
- `assign_step_ids()`：不受影响，`done_when` 作为普通字段保留

#### 1.4 tracker prompt 使用

tracker 的 system prompt 中明确要求：**有 `done_when` 的 step，必须所有条件满足才能标记为 done；无 `done_when` 的 step 根据对话上下文综合判断**。

### 2. 复用对话历史

#### 2.1 核心思路

不再手动拼接 tool_name/input/result，而是直接将 agent_loop 运行时的 `conversation` 列表快照传给 tracker，仅替换 system prompt。

#### 2.2 接口变更

`schedule_update()` 签名变更：

```python
def schedule_update(
    self,
    conversation: list[dict[str, Any]],
    *,
    loop_name: str = "root",
    trigger_tool: str = "",
) -> None:
```

#### 2.3 LLM 调用方式

```python
messages = [
    {"role": "system", "content": self._build_tracker_prompt(plan_text, is_sub_agent)},
    *conversation_snapshot,  # 原样复用（跳过原 system prompt）
    {"role": "user", "content": "根据以上对话进展，判断 plan 中哪些 step 的状态发生了变化。"},
]
```

- `conversation_snapshot` = `conversation[1:]`（跳过第 0 条 system prompt）
- 为控制 token 成本，设消息数上限（如最近 40 条），从旧消息开始截断
- `_build_tracker_prompt()` 将当前 PLAN.yaml（含 done_when）嵌入 system prompt
- conversation 中可能包含 `<system-reminder>` 和 compaction 摘要，这些对 tracker 判断无害，不做过滤以保持简洁

#### 2.4 触发时序修正

当前 `schedule_update` 在 tool message 追加到 conversation **之前**调用（loop.py:404），导致 conversation 快照缺少最新工具结果。

**修正方案：** 将 plan tracker 触发点移到 `_append_entry(conversation, tool_message, on_entry)` **之后**（loop.py 第 415 行之后），且在 `workspace:changed` 事件发射之前。这样 conversation 快照自然包含最新的工具结果。

#### 2.5 finalize 的 conversation 来源

finalize 接收 agent_loop 传入的最终 conversation 列表作为参数，不依赖"最后一次 _process 缓存"。即使本轮没有触发任何写操作工具，finalize 仍能获取完整对话上下文。

```python
# loop.py finally 块中
if plan_progress_tracker is not None and context.loop_name == "root":
    await plan_progress_tracker.finalize(conversation=list(conversation))
```

### 3. 基于 `workspace_changed` 元数据触发

#### 3.1 触发机制

不再硬编码工具名白名单，而是复用 runtime 已有的 `workspace_changed` 语义：

```python
def should_trigger(self, tool_result_metadata: dict | None) -> bool:
    if not self._plan_yaml_path.exists():
        return False
    if tool_result_metadata and tool_result_metadata.get("workspace_changed") is True:
        return True
    return False
```

当前设置 `workspace_changed=True` 的工具：`Write`（file_ops.py:356）、`Edit`（file_ops.py:403）、`RunSkillTool`（skill.py:201）。

#### 3.2 RunSkillTool 的误触发问题

当前 RunSkillTool 无条件设置 `workspace_changed=True`，即使底层 skill 是只读操作。这是已知的噪音来源，但本次不修复——有了 done_when 验收标准和完整对话历史后，tracker 误标 done 的概率已大幅降低，多一次无效 LLM 调用只是浪费少量 token，不会导致状态错误。后续可通过让 skill tool 根据实际行为设置 metadata 来精细化。

#### 3.3 agent_loop 改动

loop.py 中 plan tracker 触发逻辑调整：

```python
# 在 tool message 追加到 conversation 之后、workspace:changed 事件之前
if (
    plan_progress_tracker is not None
    and tool_result.metadata
    and tool_result.metadata.get("workspace_changed") is True
    and self._plan_yaml_path.exists()
):
    plan_progress_tracker.schedule_update(
        conversation=list(conversation),
        loop_name=context.loop_name,
        trigger_tool=resolved_tool_name or llm_tool_name,
    )
```

`should_trigger()` 方法可以简化或移除，判断逻辑直接内联到 loop.py 中（只有一个 if）。

### 4. 子智能体共享 tracker

#### 4.1 传递方式：ForkToolProvider 构造函数注入

**不修改 core 层的 ToolCallContext**（Codex 审查指出：将 host 实现细节塞入 core 协议类型会污染分层边界）。

改为通过 ForkToolProvider 的构造函数和调用链传递：

```
ChatOrchestrator 创建 tracker
  → Engine 持有 tracker 引用
    → ForkToolProvider.__init__(spawn_agent, tracker) 构造函数注入
      → ForkToolProvider.call_tool() 将 tracker 放入 ForkRequest
        → Engine._spawn_fork_agent(request) 从 request 取出
          → spawn_fork_agent() 传给子 agent_loop()
```

#### 4.2 改动点

**host/tool_host/fork.py — ForkToolProvider：**

```python
class ForkToolProvider:
    def __init__(self, spawn_agent, *, tool_registry, plan_progress_tracker=None):
        self._spawn_agent = spawn_agent
        self._tool_registry = tool_registry
        self._plan_progress_tracker = plan_progress_tracker  # 新增
```

**host/tool_host/fork.py — ForkRequest：**

```python
@dataclass(frozen=True, slots=True)
class ForkRequest:
    # ... 现有字段 ...
    plan_progress_tracker: Any | None = None  # 新增
```

**host/tool_host/fork.py — ForkToolProvider.call_tool()：**

```python
request = ForkRequest(
    # ... 现有字段 ...
    plan_progress_tracker=self._plan_progress_tracker,  # 新增
)
```

**host/engine.py — ForkToolProvider 注册：**

```python
# tracker 在 Engine 初始化时还不存在（每次 chat 才创建）
# 但 ForkToolProvider 在 Engine 初始化时注册
# 解决：Engine 持有一个 mutable 引用（如 list[tracker | None]），
# 或者在每次 chat 开始时更新 ForkToolProvider 的 tracker 引用
```

更简洁的方案：`ForkToolProvider` 持有对 `Engine` 的弱引用或 getter 函数，每次 `call_tool` 时动态获取当前 tracker。

```python
class ForkToolProvider:
    def __init__(self, spawn_agent, *, tool_registry, get_plan_tracker=None):
        self._get_plan_tracker = get_plan_tracker  # Callable[[], tracker | None]
```

**host/_engine_helpers.py — spawn_fork_agent()：**

```python
async def spawn_fork_agent(
    *,
    request: Any,
    # ... 现有参数 ...
) -> ToolResult:
    # ...
    result = await agent_loop(
        # ... 现有参数 ...
        plan_progress_tracker=request.plan_progress_tracker,  # 新增
    )
```

#### 4.3 子智能体的 conversation 传递

子智能体的 agent_loop 有自己的 `conversation` 列表（由 spawn_fork_agent 中的 system_prompt + history + user prompt 组成）。当子智能体内部触发 plan 更新时，传递的是子智能体自身的 conversation。

注意：`spawn_fork_agent()` 会通过 `build_llm_context()` 将会话历史灌入子智能体的初始 history，所以子智能体的 conversation 中实际包含了一定的父上下文（作为 history 前缀），这对 tracker 判断是有利的。

#### 4.4 子智能体专用 prompt

当 `loop_name != "root"` 时，tracker 的 system prompt 追加额外指令：

> "这是子智能体（{loop_name}）的对话。子智能体通常只负责 plan 中的部分 step。请只判断与子智能体当前任务直接相关的 step 状态，不要更新与其任务无关的 step。"

#### 4.5 子智能体不调用 finalize

agent_loop 的 finally 块中增加 `loop_name` 判断：

```python
finally:
    if plan_progress_tracker is not None and context.loop_name == "root":
        await plan_progress_tracker.finalize(conversation=list(conversation))
```

只有根 loop 负责 finalize。这保持了 finalize 在 agent_loop 的 finally 中，确保异常安全——无论 loop 因何退出（completed/paused/cancelled/failed），finalize 都会被执行。

### 5. 并发控制：单 worker 队列

#### 5.1 数据结构

```python
@dataclass
class _UpdateRequest:
    conversation: list[dict[str, Any]]  # conversation 快照（浅拷贝）
    loop_name: str                       # "root" 或 "fork-xxx"
    trigger_tool: str                    # 触发工具名
```

#### 5.2 队列机制

```python
class PlanProgressTracker:
    def __init__(self, ...):
        self._queue: asyncio.Queue[_UpdateRequest | None] = asyncio.Queue()
        self._worker_task: asyncio.Task | None = None
        self._file_lock = asyncio.Lock()  # 保护 PLAN.yaml 读-改-写

    def start(self) -> None:
        """启动后台 worker。由 ChatOrchestrator 在创建后立即调用，仅调用一次。"""
        if self._worker_task is None:
            self._worker_task = asyncio.create_task(self._worker())

    def schedule_update(self, ...) -> None:
        """入队请求，不阻塞。"""
        snapshot = list(conversation)  # 浅拷贝
        self._queue.put_nowait(_UpdateRequest(snapshot, loop_name, trigger_tool))

    async def _worker(self) -> None:
        """单 worker 串行消费。"""
        while True:
            request = await self._queue.get()
            if request is None:  # 毒丸，停止信号
                break
            # burst 合并：只合并同一 loop_name 的连续请求
            latest = request
            while not self._queue.empty():
                next_req = self._queue.get_nowait()
                if next_req is None:
                    await self._process(latest)
                    return
                if next_req.loop_name == latest.loop_name:
                    latest = next_req  # 同 loop，合并（取更新的快照）
                else:
                    # 不同 loop，先处理当前的，再处理下一个
                    await self._process(latest)
                    latest = next_req
            await self._process(latest)

    async def _process(self, request: _UpdateRequest) -> None:
        """处理单个更新请求。"""
        async with self._file_lock:
            plan_data, plan_text = self._read_plan()
            if not isinstance(plan_data, dict):
                return
            is_sub_agent = request.loop_name != "root"
            prompt = self._build_tracker_prompt(plan_text, is_sub_agent, request.loop_name)
            updates_payload = await self._call_llm(prompt, request.conversation)
            updates = self._parse_updates(updates_payload)
            if not updates:
                return
            applied = self._apply_updates(plan_data, updates)
            if not applied:
                return
            self._write_plan_atomic(plan_data)
            self._persist_status_update(applied, plan_data, request.trigger_tool, request.loop_name)
            self._emit_status_update(applied, plan_data)

    async def finalize(self, *, conversation: list[dict[str, Any]]) -> None:
        """停止接收 → 等待队列清空 → final pass。"""
        self._queue.put_nowait(None)  # 毒丸
        if self._worker_task:
            await self._worker_task
        # 最终判断，使用 agent_loop 传入的最终 conversation
        await self._final_pass(conversation)
```

#### 5.3 并发安全

- 根/子智能体共享同一个 tracker 实例，都往同一个 queue 入队
- 单 worker 串行消费，tracker 内部无竞争
- `_file_lock` 保护 PLAN.yaml 的读-改-写，防止 tracker 与智能体的 Write/Edit PLAN.yaml 操作并发（智能体的 Write/Edit 也需要获取此锁——但这需要额外的跨模块协调，实际上执行期间智能体几乎不会直接 Edit PLAN.yaml，风险很低，当前保持 tracker 内部锁即可）
- `start()` 幂等：重复调用不会创建多个 worker（`if self._worker_task is None` 守卫）
- worker 内部 try/except 包裹 `_process()`，单次失败不中断队列消费

#### 5.4 非正常退出路径

- **paused（审批等待）**：agent_loop 正常返回，finally 执行 finalize
- **cancelled（用户中断）**：agent_loop 捕获 CancelledError 后走 finally
- **failed（异常）**：finally 块保证 finalize 被调用
- finalize 传入的 conversation 是退出时刻的快照，可能末尾有未执行的 tool_call，这对 tracker 无影响（LLM 只看已完成的操作）

### 6. 状态转换校验与父节点传播

#### 6.1 合法状态转换表

```python
_VALID_TRANSITIONS: dict[str, set[str]] = {
    "pending": {"running", "done", "failed"},
    "running": {"done", "failed"},
    "done": {"running"},    # 允许回退到 running（修复误判）
    "failed": {"running"},  # failed 可重试
}
```

注：`done → running` 被允许但记录 warning 日志，为误判提供恢复路径。`done → pending` 仍然禁止。

#### 6.2 `_apply_updates()` 改造

```python
def _apply_updates(self, plan_data, updates):
    steps = self._index_steps(plan_data["steps"], {})
    applied = {}
    for step_id, status in updates.items():
        step = steps.get(step_id)
        if step is None:
            continue
        current = step.get("status", "pending")
        if current == status:
            continue
        if status not in _VALID_TRANSITIONS.get(current, set()):
            logger.warning("非法状态转换 %s: %s → %s，已忽略", step_id, current, status)
            continue
        if current == "done" and status == "running":
            logger.warning("状态回退 %s: done → running（可能是误判修复）", step_id)
        step["status"] = status
        applied[step_id] = status
    # 父节点自动传播
    self._propagate_parent_done(plan_data["steps"], applied)
    return applied
```

#### 6.3 父节点自动传播（含 done_when 检查）

```python
def _propagate_parent_done(self, steps, applied):
    """如果一个 step 的所有子 step 都为 done，且父 step 没有自己的 done_when，自动将父 step 标记为 done。"""
    for step in steps:
        children = step.get("children")
        if isinstance(children, list) and children:
            self._propagate_parent_done(children, applied)
            if all(c.get("status") == "done" for c in children if isinstance(c, dict)):
                if step.get("status") != "done":
                    # 如果父节点声明了 done_when，不自动传播——让 LLM 基于验收标准判断
                    if step.get("done_when"):
                        continue
                    step["status"] = "done"
                    applied[step["id"]] = "done"
```

### 7. 附加修复

#### 7.1 Edit PLAN.yaml 校验（不重新分配 ID）

Codex 审查指出：Edit 后调用 `_normalize_plan_yaml()` 会触发 `assign_step_ids()` 重新 DFS 编号，如果执行期插入/删除了 step，所有后续 ID 会漂移，破坏 tracker、前端、历史记录的 ID 绑定。

**修正方案：** Edit PLAN.yaml 后只做结构校验（`validate_plan_yaml()`），不重新分配 ID。ID 只在 Write PLAN.yaml 时分配（即规划阶段生成计划时）。

```python
# file_ops.py Edit 分支中
if resolved_path.name == "PLAN.yaml":
    # 执行 edit 后读取结果
    new_content = resolved_path.read_text()
    data = yaml.safe_load(new_content)
    errors = validate_plan_yaml(data)
    if errors:
        # 回滚 edit（或返回警告）
        ...
```

#### 7.2 plan_status 历史增强

`_persist_status_update()` 增加 `trigger_tool` 字段。`loop_name` 始终使用 `"root"`（Codex 审查指出：子智能体的消息不持久化到 history，如果 plan_status 用子 loop 的 loop_name，会导致流式/历史渲染不一致）。

```python
self._history_store.append({
    "kind": "plan_status",
    "loop_name": "root",  # 始终 root，保证流式/历史一致性
    "data": {
        "plan_yaml": updated_plan_text,
        "statuses": dict(statuses),
        "trigger_tool": trigger_tool,       # 新增：触发工具名
        "source_loop": source_loop_name,    # 新增：实际来源 loop（仅调试用）
    },
})
```

#### 7.3 finalize 改进

finalize 接收 agent_loop 的最终 conversation 作为参数（不依赖缓存），使用相同的 tracker prompt（含 done_when）和 LLM 调用逻辑。finalize 的 prompt 尾部追加："智能体已完成本轮对话。请做最终状态判断。"

## 需要修改的文件清单

| 文件 | 改动类型 | 说明 |
|-----|---------|------|
| `core/src/blade_agent/core/runtime/loop.py` | 修改 | 触发时序后移到 tool message 追加后；基于 workspace_changed 触发；schedule_update 传 conversation；finalize 加 loop_name 守卫和 conversation 参数 |
| `host/src/blade_agent/host/orchestrator/plan_progress.py` | 重写 | 队列化（_UpdateRequest + 单 worker + 同 loop 合并）、conversation 复用、done_when prompt、状态转换校验、父节点传播（含 done_when 检查）、_file_lock、finalize 接收 conversation |
| `host/src/blade_agent/host/orchestrator/prompt.py` | 修改 | PLANNING_MODE_CONSTRAINT 增加 done_when 字段规范和示例 |
| `host/src/blade_agent/host/orchestrator/tasks.py` | 修改 | validate_plan_yaml 增加 done_when 校验 |
| `host/src/blade_agent/host/orchestrator/chat.py` | 修改 | 创建 tracker 后调用 start()；无需修改 ToolCallContext |
| `host/src/blade_agent/host/tool_host/fork.py` | 修改 | ForkToolProvider 构造函数增加 get_plan_tracker；ForkRequest 增加 tracker 字段 |
| `host/src/blade_agent/host/tool_host/file_ops.py` | 修改 | Edit PLAN.yaml 后增加 validate_plan_yaml 校验 |
| `host/src/blade_agent/host/_engine_helpers.py` | 修改 | spawn_fork_agent 传 tracker 给 agent_loop |
| `host/src/blade_agent/host/engine.py` | 修改 | ForkToolProvider 注册时传入 get_plan_tracker getter |

**不修改的文件（保持 core 层纯净）：**
- `core/src/blade_agent/core/runtime/types.py` — ToolCallContext 不增加 plan_progress_tracker 字段

## 测试策略

1. **单元测试**：
   - 状态转换校验（合法转换、非法回退拦截、done→running 允许）
   - 父节点传播（含 done_when 的父节点不自动传播）
   - burst 合并（同 loop 合并、跨 loop 不合并）
   - done_when 字段校验
   - finalize 接收 conversation 参数
2. **集成测试**：
   - conversation 快照传递正确性
   - 子智能体 tracker 共享和触发
   - workspace_changed 触发机制
   - Edit PLAN.yaml 后校验
3. **现有测试回归**：确保所有现有测试通过

## 安全考虑

- conversation 快照为浅拷贝，tracker 只读不修改，不会影响主 agent_loop 的对话状态
- 队列使用 asyncio.Queue，协程安全
- PLAN.yaml 写入保持原有的原子写入模式（tmp + rename）
- _file_lock 防止 tracker 的读-改-写与自身并发冲突
