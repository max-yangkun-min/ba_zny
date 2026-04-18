# 技术设计

对应需求文档：[`requirements.md`](./requirements.md)

---

## 1. 架构概览

### 1.1 设计原则（按决策编号呼应）

- **D-01 / D-02 Loop 不侵入**：`core/runtime/loop.py` 和 `AgentLoopResult` 均保持零改动。压缩编排完全由 `host/orchestrator/chat.py` 在 `agent_loop()` **返回后**、下一次进入 loop 前完成，不中断正在进行的 LLM 流式生成。
- **D-07 包结构**：新增包 `host/src/blade_agent/host/sessions/compaction/`，按职责拆分为 7 个文件，每个 ≤300 行。对外仅导出 `__init__.py` 中的少量稳定 API。
- **D-11 / D-10 利用现有追加式历史**：压缩仅通过 `HistoryStore.append()` 追加一条 `kind: "compaction"` 条目，不修改或物理删除任何既有条目。`rewind` 到 compaction 之前的场景由 `entries(branch_tip)` 的 parent 链回溯原生保证；但 `checkout(position="turn_end")` 当前实现使用 `_deepest_descendant`（见 `host/sessions/history.py:410-421`），会穿越 compaction 节点，必须作为本功能的依赖项同步修复（详见第 12 节）。
- **D-14 摘要 role=user**：compaction 条目的 `message.role = "user"`，内容包在 `<compaction-summary>...</compaction-summary>` 标签内，与现有 `<planning-summary>` 一致。不使用 `system` 以避免污染 system prompt 层。
- **D-15 token 估算不侵入 core**：host 层从 `history_store.entries()` 逆向扫描取最近 assistant `message._usage.prompt_tokens` 作为精确基线，之后新增消息用 `len(text) / 4 * 1.3` 粗估增量。不新增 `AgentLoopResult` 字段。
- **D-16 并发控制复用 `_running_tasks`**：自动压缩同步发生在 `_run_chat` 内，不加额外锁；manual compaction 维护独立的 `_compaction_tasks` 字典，发现 session 正在 chat 时返回 409；不引入 session-level 通用 Lock。

### 1.2 与现有模块的位置关系

```
core/runtime/loop.py              ← 纯函数，本功能零改动
core/protocols/llm.py             ← 零改动（LLMClient.complete 已返回 _usage）
core/protocols/history.py         ← 零改动
host/sessions/history.py          ← 零改动（追加 + 分支已内置）
host/sessions/context.py          ← 极小改动：在 ContextBuilder 返回消息前
                                      若检测到 compaction 条目，按 D-10 折叠
host/sessions/compaction/         ← 新增包（本功能核心）
host/orchestrator/chat.py         ← 改动：在 _run_chat 前后插入 compaction 检查 + 触发
host/projections/builder.py       ← 改动：把 compaction 事件渲染为 turn patch
server/routes/sessions.py         ← 改动：新增 /api/sessions/{sid}/compact
server/socket_bridge.py           ← 改动：接收 chat:compact 事件；广播 compaction:* 事件
tui/commands.py                   ← 改动：新增 /compact
web/packages/core/stores/...      ← 改动：token 压力条 + 压缩状态卡片
```

### 1.3 核心数据流

```mermaid
sequenceDiagram
    participant U as 用户
    participant O as ChatOrchestrator
    participant CB as ContextBuilder
    participant C as Compactor
    participant L as agent_loop
    participant H as HistoryStore

    U->>O: 发送消息
    O->>CB: build_llm_context(branch_tip)
    CB-->>O: llm_history
    O->>C: should_compact(llm_history, usage?, ratio)
    alt 未达阈值
        O->>L: agent_loop(history, ...)
        L-->>O: result (含 usage)
        O->>C: should_compact(post-turn, usage.prompt_tokens)
        alt 超阈值
            O->>C: compact(branch_tip, ratio)
            C->>H: append(kind="compaction", {summary, archive_dir, files})
            C-->>O: CompactionResult
            O->>U: emit compaction:end
        end
    else 已超阈值（入口）
        O->>C: compact(branch_tip, ratio)
        C-->>O: new branch_tip
        O->>CB: build_llm_context(new_branch_tip)  # 重建
        O->>L: agent_loop(new_history, ...)
    end
```

**三种触发时机**：
1. **入口检查**：用户消息追加前，若当前 token > `window * ratio`，先压缩再 loop
2. **出口检查**：`agent_loop` 返回后，从 history 读最近 assistant `_usage.prompt_tokens` 作为基线判断，若超阈值立即压缩，留给下一轮
3. **错误兜底（D-13）**：`agent_loop` 抛出 `context_length_exceeded` 类错误时，立即执行强制压缩 → 重试该轮**至多一次**；仍失败则抛出明确错误给用户

**绝不在** loop 内部触发（对比 PR #450 的 mid-turn 压缩）。

---

## 2. 包结构与文件清单

```
host/src/blade_agent/host/sessions/compaction/
├── __init__.py           # 对外 API
├── types.py              # 数据类型：CompactionConfig, CompactionResult, ArchivePlan
├── token_budget.py       # token 计数 + should_compact 判断
├── cut_point.py          # 保留边界计算：在历史末尾向前累积 token 直至 budget
├── archive.py            # 工具结果外部化：写文件、生成 compaction_id、事务性回滚
├── summarizer.py         # LLM 摘要调用 + prompt 模板
└── compactor.py          # 主编排：串起 cut_point → archive → summarizer → append
```

### 2.1 `__init__.py`（对外 API，~30 行）

```python
from .types import CompactionConfig, CompactionResult, CompactionSkipped
from .compactor import Compactor
from .token_budget import estimate_tokens, should_compact

__all__ = [
    "Compactor",
    "CompactionConfig",
    "CompactionResult",
    "CompactionSkipped",
    "estimate_tokens",
    "should_compact",
]
```

`ChatOrchestrator` 和其他层**只允许**从 `compaction/__init__.py` 导入。禁止跨层引用子模块（`from .compaction.archive import ...` 禁止）。

### 2.2 `types.py`（~80 行）

```python
MIN_KEPT_BUDGET = 20_000  # D-12 下限保护

@dataclass(frozen=True)
class CompactionConfig:
    ratio: float = 0.75   # 0 表示禁用
    context_window: int = 128_000

    @property
    def enabled(self) -> bool:
        return self.ratio > 0

    @property
    def trigger_threshold(self) -> int:
        return int(self.context_window * self.ratio)

    @property
    def target_kept_budget(self) -> int:
        """压缩后保留段的 token 预算上限，下限 20k 防止高 ratio 下保留段过小。"""
        return max(MIN_KEPT_BUDGET, int(self.context_window * (1 - self.ratio)))


@dataclass(frozen=True)
class ArchivedFile:
    tool_name: str
    filename: str          # {tool_name}-{rand6}.json
    relative_path: str     # archive/{compaction_id}/{filename}
    size_bytes: int


@dataclass(frozen=True)
class CompactionResult:
    compaction_id: str     # uuid4
    new_branch_tip: str    # HistoryStore.append 返回值
    summary_text: str
    archived_files: list[ArchivedFile]
    tokens_before: int
    tokens_after: int


class CompactionSkipped(Exception):
    """非错误场景的跳过：已在压缩中、已禁用、历史太短等。"""
```

### 2.3 `token_budget.py`（~150 行）

**D-09 / D-15 两级估算**：

```python
SAFETY_FACTOR = 1.3  # 工具调用 JSON 的 token 密度显著高于 text / 4

def rough_estimate(messages: list[dict]) -> int:
    """
    纯粗估：遍历 messages，把所有 str 字段（content、tool_calls.function.arguments、
    tool_call_id、role、name）拼起来，按 len / 4 * SAFETY_FACTOR 计算。
    """

def find_last_usage_baseline(
    history_entries: list[dict],
) -> tuple[int, int] | None:
    """
    从 history entries 逆序扫描，找到最近一条 assistant message 的 _usage.prompt_tokens。
    返回 (baseline_tokens, baseline_entry_index) 或 None（首轮无基线）。
    """

def estimate_tokens(
    llm_messages: list[dict],
    *,
    history_entries: list[dict] | None = None,
) -> int:
    """
    两级策略：
    - 若 history_entries 提供且能找到基线，返回 baseline + rough_estimate(基线之后的消息)
    - 否则对整个 llm_messages 做 rough_estimate
    """

def should_compact(
    llm_messages: list[dict],
    config: CompactionConfig,
    *,
    history_entries: list[dict] | None = None,
) -> bool:
    if not config.enabled:
        return False
    return estimate_tokens(llm_messages, history_entries=history_entries) > config.trigger_threshold
```

**关键细节**：
- `_usage.prompt_tokens` 是 LLM 上一次调用时看到的**完整 prompt** 大小（含 system prompt、tools schema、history），所以以它为基线、加上"之后新增的 entries"的粗估，是最接近真实值的策略
- 基线找不到（首轮）时用整体粗估，误差可接受

### 2.4 `cut_point.py`（~150 行）

确定"保留段"的起点：从历史尾部向前累加 token，超过 `target_kept_budget` 时切断。

```python
@dataclass(frozen=True)
class CutPoint:
    keep_from_index: int       # 原历史中保留段起点
    tokens_kept: int
    tokens_to_summarize: int

def find_cut_point(
    messages: list[dict],
    config: CompactionConfig,
) -> CutPoint: ...
```

**边界情况**：
- 保留段起点必须**对齐到 user 消息**：若预算切点落在 assistant/tool 消息中间，起点向前移动到最近的 user 消息（需求 3.5）
- 保留段必须包含至少一条 user 消息（否则 LLM 不知道"该做什么"）
- 若单轮消息本身超过预算，整轮纳入保留段，宁可暂时超预算也不破坏单轮完整性；此时摘要内容会偏短，可接受
- 若整个历史都无法满足"保留最近一轮完整"，则 `CompactionSkipped`（历史太短，压缩无意义）

### 2.5 `archive.py`（~220 行）

```python
@dataclass
class ArchiveTransaction:
    """单次归档的事务句柄，持有所有已落盘路径，用于 commit / rollback。"""
    compaction_id: str
    temp_dir: Path          # {session_dir}/archive/.tmp-{compaction_id}
    final_dir: Path         # {session_dir}/archive/{compaction_id}
    written_paths: list[Path]  # 已写入的临时文件绝对路径
    committed: bool = False


class Archiver:
    def __init__(self, session_dir: Path) -> None:
        self._session_dir = session_dir

    def plan(self, messages: list[dict], compaction_id: str) -> list[ArchivedFile]:
        """识别需归档的 tool_result；生成规划但不落盘。"""

    def write(self, plan: list[ArchivedFile], messages: list[dict], compaction_id: str) -> ArchiveTransaction:
        """
        事务性写入：
        1. 创建 temp_dir = {session_dir}/archive/.tmp-{compaction_id}
        2. 逐个写入 temp_dir/{filename}
        3. 返回未 commit 的 ArchiveTransaction（文件仍在 temp_dir）
        写入过程中任何异常：自动清理 temp_dir 并 raise
        """

    def commit(self, txn: ArchiveTransaction) -> None:
        """
        原子性 rename temp_dir → final_dir。commit 之后归档对外可见。
        调用时机：history_store.append(compaction) 成功之后
        """

    def rollback(self, txn: ArchiveTransaction) -> None:
        """
        无论是否 committed，都能幂等清理：
        - 若 committed=False：rmtree(temp_dir)
        - 若 committed=True：rmtree(final_dir)
        忽略 FileNotFoundError（幂等）
        """
```

**事务顺序（Compactor 中严格遵守）**：
```
write() → summarize() → history.append(compaction) → commit()
                                                    ↓
                              任何一步失败 → rollback(txn)
```
注意 `commit` 移到 `append` 之后：append 才是整个压缩操作"对外可见"的点，归档文件在此之前保持在 `.tmp-xxx` 目录，即使进程崩溃也是不可见的脏数据，可被下次启动时扫描 `.tmp-*` 目录清理。

**归档路径**：`{session_dir}/archive/{compaction_id}/{tool_name}-{rand6}.json`
- `compaction_id` 为 uuid4（hex）
- `rand6` 为 `secrets.token_hex(3)`
- 文件内容：`{"entry_id": str, "tool_call_id": str, "tool_name": str, "content": <original>}`

**识别条件**：消息为 `role: "tool"`，**且其对应的 assistant `tool_calls[].function.name == "RunSkillTool"`**（通过 `tool_call_id` 反查），**且** `content` 序列化后超过 2KB。同时满足三个条件才归档。

- 为什么只归档 RunSkillTool：它返回业务执行结果（`create_scenario`、`add_scenario_unit` 等），不可重复、高价值。其它工具（`Read`、`Bash`、`GetSkillContent`）要么可重调、要么是静态内容，无须持久化
- 小结果不归档：< 2KB 的结果保留在摘要中，更省 token
- 文件名 `tool_name` 先尝试从 RunSkillTool 的 `content.tool_name` 字段取（业务工具名如 `add_scenario_unit`），取不到时退化为 `RunSkillTool`

**启动清理**（补充）：Engine 启动时扫描所有 session 下的 `archive/.tmp-*` 目录并删除（孤立临时文件）。

### 2.6 `summarizer.py`（~280 行）

本节的提示词设计**直接参考 pi-mono** 的 `SUMMARIZATION_SYSTEM_PROMPT` + `SUMMARIZATION_PROMPT`（见 `pi-mono/packages/coding-agent/src/core/compaction/`），结合 blade-agent 的特点做以下调整：

- 去掉 `UPDATE_SUMMARIZATION_PROMPT` 的分支（blade-agent 不走增量累积，每次压缩都重新从"最新一条 compaction + 其后"做全量摘要——见 ContextBuilder 第二阶段折叠）
- 去掉 `TURN_PREFIX_SUMMARIZATION_PROMPT`（不做 split-turn）
- 去掉 `BRANCH_SUMMARY_PROMPT`（blade-agent 的分支机制在 JsonlHistoryStore 层面处理，不需要跨分支摘要）
- **新增**"归档目录清单"注入到 user payload 尾部，指导 LLM 在 `## Critical Context` 段列出"可回读的归档文件路径"

#### 2.6.1 Prompt 常量（写死在 `summarizer.py` 顶部，**中文**）

```python
SUMMARIZATION_SYSTEM_PROMPT = """\
你是一个对话上下文压缩助手。你的任务是阅读用户与 AI 助手之间的对话，然后按照下面指定\
的确切格式输出一份结构化摘要。

不要续写对话。不要回答对话中出现的任何问题。只输出结构化摘要本身。
"""

SUMMARIZATION_PROMPT = """\
以上是一段需要压缩的对话。请生成一份结构化的上下文快照摘要，另一个 LLM 将依据它继续\
完成工作。

必须严格按照以下格式输出：

## 用户目标
[用户想完成什么？如果这段对话涉及多个任务，可以分条列出。]

## 约束与偏好
- [用户提到的任何约束、偏好或要求]
- [如果没有，填写 "(无)"]

## 进展
### 已完成
- [x] [已完成的任务或变更]

### 进行中
- [ ] [当前正在进行的工作]

### 受阻
- [如果有阻塞进度的问题，在此列出]

## 关键决策
- **[决策]**：[简要理由]

## 下一步
1. [按顺序列出接下来应该发生的事情]

## 关键上下文
- [继续工作所需的任何数据、示例或引用]
- [精确保留文件路径、函数名、错误消息等原文]
- [如果本次压缩归档了历史工具结果，在这里列出它们的相对路径，以便后续 agent 通过 \
  Read 工具按需回读]
- [如果不适用，填写 "(无)"]

每一段保持简洁。文件路径、函数名、错误消息必须逐字保留，不要改写。
"""

ARCHIVE_HINT_TEMPLATE = """\

本次压缩归档了以下工具调用结果（路径相对于 session 目录）。如果后续需要其中任何一\
份，请在 `## 关键上下文` 一段中引用对应路径，让后续轮次知道去哪里找：

{archive_listing}
"""
```

**Section 头与 `ContextBuilder` 折叠的契约**：压缩条目的 content 完整保留 LLM 返回的中文 Markdown，外层由 Compactor 包一层 `<compaction-summary>...</compaction-summary>`。下游识别摘要不依赖任何特定 section 头（section 头纯粹是 prompt 引导 LLM 组织内容用，不作解析锚点）。

#### 2.6.2 Prompt 组装顺序（参考 pi-mono `generateSummary`）

```python
async def summarize(
    self,
    to_summarize: list[dict],
    archived_files: list[ArchivedFile],
    *,
    cancel_event: asyncio.Event,
) -> str:
    conversation_text = _serialize_conversation(to_summarize)

    prompt_text = (
        f"<conversation>\n{conversation_text}\n</conversation>\n\n"
        f"{SUMMARIZATION_PROMPT}"
    )
    if archived_files:
        listing = "\n".join(
            f"- `{f.relative_path}` ({f.tool_name}, {f.size_bytes} bytes)"
            for f in archived_files
        )
        prompt_text += ARCHIVE_HINT_TEMPLATE.format(archive_listing=listing)

    messages = [{"role": "user", "content": prompt_text}]
    # 最多重试 3 次：超时 / 网络错 / 空返回
    for attempt in range(3):
        if cancel_event.is_set():
            raise asyncio.CancelledError
        try:
            response = await self._llm.complete(
                messages=messages,
                config=replace(self._llm_config, system_prompt=SUMMARIZATION_SYSTEM_PROMPT),
            )
            text = _extract_text(response)
            if text and text.strip():
                return text
        except (TimeoutError, LLMError):
            if attempt == 2:
                raise
    raise SummarizerError("LLM returned empty response 3 times")
```

#### 2.6.3 `_serialize_conversation` 的序列化规则

按 `role` + `content` 按行铺开：

```
[user]
<user 原文或注入后的 content>

[assistant]
<assistant 文本 content>
<tool_calls>
  - <tool_name>(args_preview)
</tool_calls>

[tool:read_file]
<tool result 原文或"(archived at path)"占位>

...
```

**关键细节**：被归档的 tool message（即满足上述三条件的 RunSkillTool 结果）在序列化中替换为 `(archived at archive/{compaction_id}/{filename})` 而非完整 content。归档判定必须与 `Archiver._archive_payload` 一致（通过同一函数）——否则 serializer 的 archived_iter 会与 Archiver 的 plan 错位。

#### 2.6.4 降级行为

- `cancel_event` 触发：抛 `asyncio.CancelledError`，Compactor 捕获后 rollback 归档临时目录，emit `compaction:abort`
- 3 次 LLM 调用均失败：抛 `SummarizerError`，Compactor 捕获后进入错误分支（累计失败次数 + 可能触发 truncation fallback）
- LLM 返回空或无法解析为合法 Markdown：同上，按失败处理

#### 2.6.5 关于语言

系统 prompt 与 section 标题全部采用**中文**，与 blade-agent 面向中文用户的整体语调一致。Section 头（如 `## 用户目标`、`## 关键决策`）不作代码解析锚点，仅用于引导 LLM 组织输出，因此"中文 key"不会带来解析脆弱性。

前端/TUI 展示摘要时直接渲染中文 Markdown。

后续若支持多语言会话（英文、日文等），再考虑基于会话语种动态切换 prompt 文本；本次迭代不做。

### 2.7 `compactor.py`（~250 行，主编排）

```python
class Compactor:
    def __init__(
        self,
        *,
        history_store: HistoryStore,
        context_builder: ContextBuilder,
        archiver: Archiver,
        summarizer: Summarizer,
        config: CompactionConfig,
        event_handler: EventHandler,
    ) -> None: ...

    async def run(
        self,
        *,
        session_id: str,
        branch_tip: str | None,
        cancel_event: asyncio.Event,
        trigger: Literal["auto", "manual"],
    ) -> CompactionResult: ...

    def should_run(
        self,
        messages: list[dict],
        *,
        usage_hint: int | None = None,
    ) -> bool: ...
```

**`run()` 主步骤**（伪代码）：

```python
compaction_id = uuid4().hex
state = self._load_compaction_state(session_id)  # 读取失败计数
txn = None
emit("compaction:start", compaction_id=..., tokens_before=..., trigger=trigger)

try:
    entries = history_store.entries(branch_tip=branch_tip)
    messages = context_builder.build_llm_context(branch_tip=branch_tip)
    cut = find_cut_point(messages, config)
    if cut is None:
        raise CompactionSkipped("history too short")
    to_summarize = messages[:cut.keep_from_index]
    plan = archiver.plan(to_summarize, compaction_id)
    txn = archiver.write(plan, to_summarize, compaction_id)  # 写到 .tmp-{id}/

    summary = await summarizer.summarize(
        to_summarize, plan, cancel_event=cancel_event,
    )

    new_tip = history_store.append(
        {
            "kind": "compaction",
            "loop_name": "root",
            "message": {
                "role": "user",  # D-14：不是 system
                "content": f"<compaction-summary>\n{_render_summary(summary, plan)}\n</compaction-summary>",
            },
            "data": {
                "compaction_id": compaction_id,
                "archive_dir": f"archive/{compaction_id}",
                "archived_files": [asdict(f) for f in plan],
                "tokens_before": cut.tokens_before,
                "tokens_after": estimate_summary_tokens(summary) + cut.tokens_kept,
                "saved_ratio": 1 - (tokens_after / cut.tokens_before),
                "trigger": trigger,
            },
        },
        branch_tip=branch_tip,
    )
    archiver.commit(txn)            # 归档只在 append 成功后才变可见
    self._reset_failure_count(session_id)
    emit("compaction:end", ...)
    return CompactionResult(...)

except asyncio.CancelledError:
    if txn is not None:
        archiver.rollback(txn)
    emit("compaction:abort", compaction_id=compaction_id, reason="user_cancel")
    raise
except Exception as exc:
    if txn is not None:
        archiver.rollback(txn)
    self._increment_failure_count(session_id)  # 持久化到 compaction_state.json
    if state.consecutive_failures + 1 >= 3:
        return await self._truncation_fallback(
            session_id=session_id, branch_tip=branch_tip,
            compaction_id=compaction_id, tokens_before=cut.tokens_before,
        )
    emit("compaction:error", compaction_id=compaction_id, reason=str(exc),
         fallback_applied=False)
    raise
```

**truncation fallback**（需求 6.5）：跳过 LLM 调用，直接 `history_store.append` 一条 placeholder compaction 条目，content 为 `<compaction-summary>早期对话因整理失败已省略，归档目录：archive/{compaction_id}</compaction-summary>`，归档目录为空或仅包含"失败说明"文件。emit `compaction:error(fallback_applied=True)`。

**失败计数状态**：`{session_dir}/compaction_state.json`，结构 `{"consecutive_failures": int, "last_failure_at": iso8601}`。成功一次压缩即重置。

**关键设计**：
1. `archiver.write()` 输出到 `.tmp-{id}/`，`append(compaction)` 成功后才 `commit` 改名到可见目录。进程崩溃时 `.tmp-*` 目录是孤立垃圾，下次启动扫描清理
2. `cut_point is None` 时抛 `CompactionSkipped`，属于非错误场景，不计失败
3. `CancelledError` 不计失败（用户明示中断不应影响 3 次降级计数）

---

## 3. ContextBuilder 改动

`context.py` 中 `build_llm_context` 已把 `kind == "compaction"` 纳入 `LLM_CONTEXT_KINDS`，但当前实现没有对 compaction 做"覆盖前文"的语义。**不能**简单加"找最新 compaction 索引，从该索引开始收集"——这会与既有 planning 折叠逻辑冲突（Codex 审查 §4）。

### 3.1 两阶段折叠顺序

```python
def build_llm_context(self, *, branch_tip=None) -> list[dict]:
    entries = self._store.entries(branch_tip=branch_tip)
    # 阶段 1（既有）：planning 折叠——把已有 planning_summary 覆盖的 planning 段内
    #                的普通 message 过滤掉，产出 intermediate_messages（包含
    #                message / planning_summary / compaction 三类）
    intermediate = self._apply_planning_folding(entries)
    # 阶段 2（新增）：compaction 覆盖——在 intermediate 流中找到最后一条
    #                kind=compaction 的条目索引 k，返回 intermediate[k:]
    #                （该 compaction 及其后所有 intermediate 条目）
    return self._apply_compaction_folding(intermediate)
```

**为什么"先 planning 后 compaction"**：
- planning 折叠是"段内折叠"：由 `planning_enter/exit` 成对界定，结果被 `planning_summary` 代表
- compaction 折叠是"整体前缀折叠"：最新 compaction 覆盖它之前所有已折叠后的消息
- 如果反过来先做 compaction 截断，planning 段的 `enter/exit` 可能被分割到截断线两侧，导致第二遍 planning 折叠无法识别完整段

### 3.2 同 planning 模式并存

当 compaction 触发时若正处在 planning 段中间（即已有 `planning_enter` 但尚无 `planning_exit`），为简化本次迭代：

**规则**：`Compactor.should_run()` 在 planning 段活跃期间返回 False（跳过自动压缩）。planning 结束后若仍超阈值，再正常触发。

理由：planning 中间压缩会破坏 planner 对"本 plan 范围内上下文"的认知，边界过复杂。用户手动 `/compact` 也同样在 planning 活跃时返回 `CompactionSkipped("planning mode active")`。

### 3.3 与 rewind / 分支的交互（D-11）

- rewind 到 compaction **之前**节点开新分支：`entries(branch_tip=新分支)` 由 parent 链回溯原生不含之后的 compaction，折叠逻辑自动返回完整早期历史
- rewind 到 compaction **之后**节点开新分支：新分支继承所有在它之前的 compaction 条目，归档目录以只读方式共享
- 依赖项：`JsonlHistoryStore.checkout(position="turn_end")` 必须修正为"该 checkpoint 所属 turn 的尾节点"，不得使用 `_deepest_descendant`（见第 12 节）

---

## 4. ChatOrchestrator 集成点

`_run_chat` 在三个地方与 compactor 交互：入口检查、错误兜底、出口检查。全部在 host 层，core 零改动。

### 4.1 入口检查

```python
llm_history = context_builder.build_llm_context(branch_tip=request.branch_tip)
entries = history_store.entries(branch_tip=request.branch_tip)

if self._compactor and self._compactor.should_run(llm_history, history_entries=entries):
    cancel_event = self._register_compaction_cancel(request.session_id)
    try:
        result = await self._compactor.run(
            session_id=request.session_id,
            branch_tip=request.branch_tip,
            cancel_event=cancel_event,
            trigger="auto",
        )
        request = replace(request, branch_tip=result.new_branch_tip)
        llm_history = context_builder.build_llm_context(branch_tip=result.new_branch_tip)
    except CompactionSkipped:
        pass  # 历史太短 / planning 活跃：正常继续
    except asyncio.CancelledError:
        pass  # 用户中断压缩：正常继续
```

### 4.2 错误兜底（D-13）

```python
try:
    loop_result = await agent_loop(...)
except ContextLengthExceeded:
    # 强制压缩 + 单次重试
    try:
        result = await self._compactor.run(
            session_id=request.session_id,
            branch_tip=current_branch_tip_ref[0],
            cancel_event=cancel_event,
            trigger="forced_retry",
        )
        # 用压缩后的 history 重新跑一轮
        llm_history = context_builder.build_llm_context(branch_tip=result.new_branch_tip)
        loop_result = await agent_loop(...)  # 第二次也失败就抛出
    except Exception as retry_exc:
        raise RuntimeError("上下文整理后仍超出模型限制，请开启新会话") from retry_exc
```

`ContextLengthExceeded` 由 `LLMClient` 在 OpenAI-兼容错误（HTTP 400 + code 匹配）时抛出；host 层 `client.py` 现有错误处理需扩展识别此类错误（详见第 12 节依赖项）。

### 4.3 出口检查（agent_loop 返回后）

```python
entries_after = history_store.entries(branch_tip=current_branch_tip_ref[0])
post_history = context_builder.build_llm_context(branch_tip=current_branch_tip_ref[0])

if self._compactor and self._compactor.should_run(
    post_history, history_entries=entries_after
):
    await self._compactor.run(
        session_id=request.session_id,
        branch_tip=current_branch_tip_ref[0],
        cancel_event=cancel_event,
        trigger="auto",
    )
```

**token 基线读取**：`token_budget.find_last_usage_baseline(entries_after)` 从 entries 逆序找到最近 assistant message 的 `_usage.prompt_tokens`，不经过 `AgentLoopResult`。`host/llm/client.py:369-370` 已把 `_usage` 写回 assistant message，`_persist_runtime_entry` 原样透传（见 Codex 审查 §2）。

### 4.4 手动压缩

新增 server endpoint 与 socket.io 事件：

```
POST /api/sessions/{sid}/compact
socket.io: chat:compact
```

都调用 `ChatOrchestrator.run_manual_compaction(session_id)`：

```python
async def run_manual_compaction(self, session_id: str) -> CompactionResult | dict:
    if not self._compactor.config.enabled:
        return {"status": "disabled", "message": "压缩已禁用（COMPACTION_RATIO=0）"}
    if session_id in self._running_tasks:
        raise HTTPException(409, "会话正在对话中，请等待结束后再整理")
    if session_id in self._compaction_tasks:
        raise HTTPException(409, "已有压缩任务进行中")

    cancel_event = asyncio.Event()
    task = asyncio.create_task(self._compactor.run(
        session_id=session_id,
        branch_tip=history_store.active_branch,
        cancel_event=cancel_event,
        trigger="manual",
    ))
    self._compaction_tasks[session_id] = (task, cancel_event)
    try:
        return await task
    finally:
        self._compaction_tasks.pop(session_id, None)
```

### 4.5 中断协议

`stop(session_id)` 需要同时能取消 chat 和独立的 manual compaction：
- 若 `_running_tasks[session_id]` 存在 → 取消 chat 任务（原有行为）
- 若 `_compaction_tasks[session_id]` 存在 → `cancel_event.set()` 触发 Summarizer 退出，Compactor rollback

---

## 5. 事件系统

| 事件名 | 触发时机 | payload |
|--------|----------|---------|
| `compaction:start` | compactor.run 入口 | `{compaction_id, tokens_before, trigger: "auto"\|"manual"\|"forced_retry"}` |
| `compaction:progress` | 摘要流式 token 到达（可选） | `{compaction_id, chars_so_far}` |
| `compaction:end` | append 成功 | `{compaction_id, tokens_before, tokens_after, saved_ratio, archived_count}` |
| `compaction:abort` | 用户中断 | `{compaction_id, reason: "user_cancel"}` |
| `compaction:error` | 失败 | `{compaction_id, reason, fallback_applied: bool}` |

`SocketBridge` 订阅这些事件，广播到前端订阅者（房间：`session:{sid}`）。

---

## 6. Projection / 前端渲染

### 6.1 ProjectionBuilder

`compaction` 条目在 `ProjectionBuilder` 中被映射为一个独立 turn 类型 `TurnKind.COMPACTION`。`TurnProjection` 的 payload：

```json
{
  "kind": "compaction",
  "compaction_id": "...",
  "summary_preview": "用户正在处理 X，已经完成 Y ...",
  "archived_count": 3,
  "tokens_before": 95_000,
  "tokens_after": 18_000,
  "trigger": "auto"
}
```

### 6.2 前端

- **Token 压力条**：现有 `use-token-pressure` hook（PR #450 已实现可复用）。按当前会话可见 token / context_window 显示百分比。ratio 前 10% 黄色、达 ratio 红色
- **压缩卡片**：当 `compaction:start` 事件到达时，在对话流上方显示一个小卡片，含进度 + 取消按钮；`compaction:end` 后替换为一条"对话已整理，压缩 N% token"的历史条目
- **历史加载一致性**（需求 7）：通过 REST 拉历史时，`ProjectionBuilder` 会把 `compaction` 条目渲染成相同的历史条目结构，不包含"进度"状态，结果等价

### 6.3 TUI

- `/compact` 命令：调 `ChatOrchestrator.run_manual_compaction`
- 压缩中：状态栏显示"正在整理对话历史..."
- ESC：设置 cancel_event

---

## 7. 配置

唯一环境变量 / `EngineConfig` 字段：

```python
class EngineConfig:
    compaction_ratio: float = 0.75  # 0 = disabled
```

`env`: `COMPACTION_RATIO=0.75`

`EngineConfig` 中验证 `0 <= ratio < 1`，非法值走默认。

`context_window` 沿用既有 `LLMRequestConfig.context_window`。

---

## 8. 测试策略

测试分三层：**逻辑正确性（单测 + 集成测）+ 效果质量（fixture 驱动）+ 端到端冒烟**。

### 8.0 `Compactor` 的可独立测试设计

为了让 Compactor 在无真实 LLM、无真实文件系统、无真实 history store 的情况下可以被完整测试，所有外部依赖通过构造函数注入，测试替身在 `tests/compaction/conftest.py` 中统一提供：

```python
# tests/compaction/conftest.py （新增）
class FakeLLMClient:
    """记录所有 complete 调用的参数；按队列返回预设回复。"""
    def __init__(self, responses: list[str | Exception]) -> None: ...
    async def complete(self, messages, *, config, ...) -> dict: ...

class InMemoryHistoryStore:
    """实现 HistoryStore Protocol；用 list 存 entries；支持 branch_tip 回溯。"""

@pytest.fixture
def isolated_session_dir(tmp_path) -> Path:
    d = tmp_path / "session_01"
    d.mkdir()
    return d

@pytest.fixture
def fake_compactor(isolated_session_dir, ...) -> Compactor:
    """组装一个完全可控的 Compactor 实例，供所有测试复用。"""
```

这保证 `test_compactor.py` 不依赖任何外部服务，运行 `uv run pytest tests/compaction/test_compactor.py` 永远是秒级完成的离线测试。

### 8.1 单元测试（按子模块，离线，逻辑正确性）

```
tests/compaction/
├── conftest.py              # FakeLLMClient / InMemoryHistoryStore / fixtures
├── test_token_budget.py     # rough_estimate 粗估公式；_usage 基线读取；两级估算组合；JSON 工具调用的安全系数
├── test_cut_point.py        # 切点对齐到 user 消息；单轮超预算整轮保留；历史过短抛 CompactionSkipped
├── test_archive.py          # ArchiveTransaction 三态（write → commit → rollback）；commit 前可见性；.tmp- 目录孤立可清
├── test_summarizer.py       # prompt 文本完全匹配（含 <conversation> 包裹 + ARCHIVE_HINT）；3 次重试后抛错；cancel_event 中断
└── test_compactor.py        # 主流程：成功 / cancel / write 失败 / summarize 失败 / append 失败 / 降级
```

`test_summarizer.py` 的 prompt 匹配需断言：
- `system_prompt` 完全等于 `SUMMARIZATION_SYSTEM_PROMPT`
- user payload 以 `<conversation>\n` 开头、以 `\n</conversation>\n\n` + `SUMMARIZATION_PROMPT` 主体开始
- 若有归档，payload 末尾含 `ARCHIVE_HINT_TEMPLATE` 格式化结果
这是对"prompt 不被误改"的防护。

### 8.2 Compactor 效果测试（fixture 驱动，离线 + 在线）

**目的**：不仅验证流程正确，还要验证"压缩后的摘要对继续对话真的有用"。

#### 8.2.1 结构完整性测试（离线，FakeLLM 回放）

```
tests/compaction/fixtures/
├── conversation_refactor.json   # 50 轮文件重构对话
├── conversation_debug.json      # 30 轮 bug 调试对话
├── conversation_data_qa.json    # 40 轮数据分析对话
├── conversation_long_tool.json  # 含多个 10KB+ 工具结果
└── expected_summary_structure.txt  # 合法摘要的 section 骨架
```

每个 fixture 是一段合成或脱敏的真实对话（无敏感信息）。对每个 fixture：

```python
# tests/compaction/test_compactor_structure.py
@pytest.mark.parametrize("fixture_name", FIXTURES)
def test_compaction_summary_structure(fixture_name, fake_compactor_with_golden_llm):
    """用 FakeLLMClient 回放预录制的摘要，验证结构解析 + 归档 + ContextBuilder 折叠行为。"""
    entries = load_fixture(fixture_name)
    store.load(entries)

    result = run_sync(fake_compactor.run(...))

    # 结构断言
    ctx_after = context_builder.build_llm_context(branch_tip=result.new_branch_tip)
    assert len(ctx_after) < len(entries)
    compaction_entry = ctx_after[0]
    content = compaction_entry["content"]
    assert content.startswith("<compaction-summary>")
    for section in ["## 用户目标", "## 进展", "## 关键决策", "## 下一步", "## 关键上下文"]:
        assert section in content

    # 归档断言
    assert result.archived_files
    for f in result.archived_files:
        assert (session_dir / f.relative_path).exists()

    # token 下降断言
    assert result.tokens_after < result.tokens_before * 0.6  # 至少省 40%
```

#### 8.2.2 语义保真度测试（在线，小模型，默认跳过）

一组"关键事实保留"测试：fixture 中人工标注某些"必须在摘要中保留"的关键字（如特定文件路径、函数名、错误消息、数字参数），压缩后断言摘要包含这些关键字。

```
tests/compaction/fixtures/conversation_refactor.json
  └── .meta.must_preserve: ["host/sessions/history.py", "JsonlHistoryStore",
                             "PR #450", "20000 tokens"]
```

```python
# tests/compaction/test_compactor_fidelity.py
@pytest.mark.compaction_online  # pytest 标记，默认跳过
@pytest.mark.parametrize("fixture_name", FIXTURES)
def test_summary_preserves_critical_facts(fixture_name, real_compactor):
    """用真实 LLM 跑压缩，断言 must_preserve 关键字全部出现在摘要中。"""
    fx = load_fixture(fixture_name)
    result = run_sync(real_compactor.run(...))
    summary = read_compaction_text(result)
    missing = [kw for kw in fx.must_preserve if kw not in summary]
    assert not missing, f"压缩丢失关键字：{missing}"
```

**运行方式**：`uv run pytest -m compaction_online`。CI 默认不跑；本地/夜间任务用真实 LLM 跑一次。这是"质量保险"，不是"阻塞 CI"。

#### 8.2.3 Roundtrip 测试：摘要能否支撑继续对话（在线，默认跳过）

```python
# tests/compaction/test_compactor_roundtrip.py
@pytest.mark.compaction_online
@pytest.mark.parametrize("fixture_name,probe_questions", [
    ("conversation_refactor.json", [
        ("用户最初要重构哪个文件？", ["history.py"]),
        ("当前阻塞是什么？", ["900 行", "行数"]),
    ]),
    # ...
])
def test_llm_can_answer_after_compaction(fixture_name, probe_questions, real_compactor, real_llm):
    """压缩后，用压缩后的 llm_context 追加"探针问题"再请求一次 LLM，
    断言 LLM 的回答包含 fixture 标注的关键词。"""
    ...
```

这验证"摘要是否真的让下游 LLM 具备继续工作的能力"——是最贴近真实效果的测试。

#### 8.2.4 压缩率基准测试

```python
# tests/compaction/test_compactor_metrics.py
def test_compression_ratio_benchmark(fixture_name, real_compactor):
    """记录每个 fixture 的 tokens_before / tokens_after / saved_ratio，
    写入 tests/compaction/benchmark_report.json 供人工比对。"""
```

用于版本迭代时回归比较：改了 prompt 或 cut_point 策略后压缩率是变好还是变差。

### 8.3 集成测试（orchestrator 层）

```
tests/test_orchestrator_compaction.py      # _run_chat 入口/出口自动触发
tests/test_orchestrator_compaction_retry.py # D-13: context_length_exceeded → forced compaction → 单次重试
tests/test_compaction_rewind.py            # D-11: rewind 到 compaction 之前 / 之后开新分支
tests/test_compaction_checkout_turn_end.py # JsonlHistoryStore.checkout(turn_end) 修正后不穿越 compaction
tests/test_compaction_manual.py            # manual /compact + COMPACTION_RATIO=0 禁用反馈 + 409 并发
tests/test_compaction_abort.py             # ESC 在 write 阶段 / summarize 阶段 / 出口压缩阶段分别触发
tests/test_compaction_failure_counter.py   # 跨压缩尝试连续 3 次失败 → truncation fallback + state 持久化
tests/test_context_builder_compaction.py   # planning + compaction 并存：三种边界顺序
```

### 8.2 集成测试

```
tests/test_orchestrator_compaction.py      # _run_chat 入口/出口自动触发
tests/test_orchestrator_compaction_retry.py # D-13: context_length_exceeded → forced compaction → 单次重试
tests/test_compaction_rewind.py            # D-11: rewind 到 compaction 之前 / 之后开新分支
tests/test_compaction_checkout_turn_end.py # JsonlHistoryStore.checkout(turn_end) 修正后不穿越 compaction
tests/test_compaction_manual.py            # manual /compact + COMPACTION_RATIO=0 禁用反馈 + 409 并发
tests/test_compaction_abort.py             # ESC 在 write 阶段 / summarize 阶段 / 出口压缩阶段分别触发
tests/test_compaction_failure_counter.py   # 跨压缩尝试连续 3 次失败 → truncation fallback + state 持久化
tests/test_context_builder_compaction.py   # planning + compaction 并存：三种边界顺序
```

### 8.3 Projection / 一致性测试

```
tests/test_projection_compaction.py        # 流式 compaction:* 事件 vs REST 历史加载 → 相同 TurnProjection
```
需特别确认：projections/builder.py 中既有的 `system:compaction:start/end` 旧投影分支（见 `host/projections/builder.py:170-195`）必须统一迁移到新 `compaction:*` 事件名，否则双轨失配。

### 8.4 token 估算测试

```
tests/test_token_budget.py                 # rough_estimate + find_last_usage_baseline + estimate_tokens 两级
```
特别覆盖：含大量 JSON 工具调用的消息、_usage 缺失时降级、基线 + 增量的组合。

### 8.5 端到端（可选）

`tui` 冒烟 + web browser 手动验证 token 压力条、压缩卡片、ESC 中断。

### 8.6 覆盖率目标

- `compaction/` 包（7 个文件）：**行覆盖 ≥ 90%**，分支覆盖 ≥ 80%
- `ContextBuilder` 改动部分：**行覆盖 100%**（与 planning 折叠的交互必须全覆盖）
- `ChatOrchestrator` compactor 集成点：**行覆盖 ≥ 85%**
- CI 中用 `uv run pytest --cov=blade_agent.host.sessions.compaction --cov-report=term-missing --cov-fail-under=90 tests/compaction/` 强制卡点

### 8.7 相应任务调整

任务 2（压缩核心包）必须交付：
- 单元测试文件 5 个（test_token_budget / test_cut_point / test_archive / test_summarizer / test_compactor）
- `conftest.py` 的 FakeLLMClient + InMemoryHistoryStore + fixtures
- 至少 3 个 fixture JSON（refactor / debug / long_tool）
- `test_compactor_structure.py`（离线，走 FakeLLM 回放）
- `test_compactor_fidelity.py` 和 `test_compactor_roundtrip.py` 的骨架（标 `@pytest.mark.compaction_online`，默认跳过）
- `test_compactor_metrics.py` 基准脚本

任务 6 完成后，跑一次 `-m compaction_online` 人工验证质量；结果写到 PR 描述。

---

## 9. 安全 / 失败模式

| 场景 | 行为 |
|------|------|
| 摘要 LLM 超时 / 报错 | 归档 rollback；不写入 compaction 条目；下一轮重试。连续 3 次失败走 truncation fallback 并提示用户 |
| 用户 ESC | `cancel_event.set()` → Summarizer 抛 CancelledError → Archiver.rollback → emit compaction:abort |
| 并发触发（chat + manual） | orchestrator 的 session-level lock；manual 返回 409 |
| 归档磁盘写失败 | rollback 已写文件，abort compaction |
| 压缩后 rewind 到压缩前 | 新分支的 `entries()` 本就不含 compaction → 原始历史完整可见（JsonlHistoryStore 分支语义） |
| 归档目录被外部删除 | Read 工具读取时返回错误；不影响会话继续；摘要文本仍保留关键信息 |

---

## 10. 迁移 / 兼容

本功能为新增能力，无需迁移。

旧会话（无 compaction 条目）：`ContextBuilder` 行为与现在完全相同，新增的折叠逻辑仅在遇到 compaction 条目时激活。

---

## 11. 行数预估

| 文件 | 预估行数 |
|------|----------|
| `compaction/__init__.py` | 30 |
| `compaction/types.py` | 80 |
| `compaction/token_budget.py` | 120 |
| `compaction/cut_point.py` | 150 |
| `compaction/archive.py` | 200 |
| `compaction/summarizer.py` | 250 |
| `compaction/compactor.py` | 250 |
| `context.py` 增量 | +30 |
| `orchestrator/chat.py` 增量 | +80 |
| `projections/builder.py` 增量 | +60 |
| `server` 路由 + socket | +80 |
| `web` stores + UI | +200 |
| `tui` 命令 | +40 |
| 测试总量 | ~1200 |

**总体规模**：新增约 1600 行生产代码 + 1200 行测试。所有生产代码文件均在 900 行限制以内，目标 ≤300。

---

## 12. 依赖项（本功能之前必须完成的修复）

以下是本功能正确性所依赖的现有代码修复，不属于压缩模块本身但必须同步完成，应作为任务拆分中的前置任务：

### 12.1 `JsonlHistoryStore.checkout(position="turn_end")` 语义修正

**现状**：`host/sessions/history.py:198-208` 的 `checkout(turn_end)` 使用 `_deepest_descendant(checkpoint_id)`（410-421 行），沿着"最后一个 child"走到最深后代，**会穿越 compaction 节点**。

**问题**：用户想回到压缩**之前**的某个 turn 末尾开新分支时，`turn_end` 会把 branch_tip 设到那个 turn 末尾的最深后代——而最深后代可能已经跨过了一次 compaction，导致新分支仍然继承了压缩。

**修正方向**：`turn_end` 应定位到"该 checkpoint 所属 turn 的尾节点"。具体定义：从 checkpoint 出发向下走，直到遇到下一个 `kind == "message" 且 message.role == "user"` 的条目前停止（即下一轮开始前的最后一个节点）。

### 12.2 `LLMClient` 错误分类

**现状**：`host/llm/client.py` 的错误处理把所有 LLM 错误抛成通用异常。

**需求**：在 OpenAI-兼容错误中识别 `context_length_exceeded`（HTTP 400 + `error.code` 或 `error.type` 匹配），抛出独立的 `ContextLengthExceeded` 异常供 orchestrator 捕获。

具体识别规则（至少涵盖）：
- `error.type == "invalid_request_error"` 且 `error.code == "context_length_exceeded"`
- `error.message` 包含 `"context length"`、`"maximum context length"`、`"too long"` 等关键词（模糊匹配）

### 12.3 Engine 启动时孤儿临时目录清理

扫描 `{sessions_root}/*/archive/.tmp-*` 并删除。进程崩溃后遗留的归档临时目录不会自动失效，需要启动时清理。

---

## 13. 未决问题（留给评审）

1. 手动 `/compact` 时若 token 远低于阈值，是否还执行？当前设计是"执行"，用户明示意图；若用户只是想看效果，压缩质量会因为输入太短而差。**提议**：保持执行，但若 `to_summarize` 为空则抛 `CompactionSkipped`
2. Summarizer 使用的模型：当前固定复用主模型；是否未来允许在会话配置里指定"廉价模型做摘要"？**本迭代不做**，留扩展点
3. 压缩摘要本身是否也计入 token 阈值？答：计入。摘要也是 LLM 上下文的一部分
4. 多次压缩累积后，上一次摘要是否也应被新一轮压缩再次摘要？答：应该，自动成立——`build_llm_context` 仍只返回最新 compaction 及其后的消息，而进入压缩的 `to_summarize` 正是"最新 compaction + 之后的消息"的一个子集
