# 技术设计：Autotune Runner

## 架构概览

```
Claude Code（调优主体）
  │
  ├─ 调用 runner: uv run python -m blade_agent.autotune \
  │                  --skill "_通用作战筹划" \
  │                  --prompt "规划攻占岛屿..." \
  │                  --log /tmp/autotune.log
  │
  ├─ runner 内部:
  │    Engine API ──→ agent_loop ──→ 子智能体 fork
  │       │              │               │
  │       │    AutotuneEventHandler      │
  │       │         │                    │
  │       │    ┌────┴────┐              │
  │       │    │ 日志文件  │  ←── 事件流 ──┘
  │       │    │ (tail -f) │
  │       │    └────┬────┘
  │       │         │
  │       │    ┌────┴────┐
  │       │    │ .stall  │  ←── 120s 无事件时创建
  │       │    └─────────┘
  │       │
  │       └── 完成后输出 result.json (覆盖率、缺失工具)
  │
  ├─ Claude Code 读日志 → 归因分析 → 改代码
  └─ 再次调用 runner（可断点续调）
```

## 模块设计

### 入口：`core/src/blade_agent/core/autotune.py`

放在 core 模块，因为它直接依赖 Engine API。通过 `python -m blade_agent.autotune` 调用。

```python
# 命令行接口
python -m blade_agent.autotune \
  --prompt "使用 _通用作战筹划 技能..." \   # 必填：用户 prompt
  --log ./autotune.log \                    # 可选：日志路径，默认 logs/autotune.log
  --workspace ./workspace \                 # 可选：工作区路径
  --session SESSION_ID \                    # 可选：断点续调的 session ID
  --model qwen/qwen3.5-27b \               # 可选：覆盖 .env 中的模型
```

### 核心组件

#### 1. AutotuneEventHandler

实现 `EventHandler` 协议，负责：
- 写人类可读日志
- 卡住检测
- AskUserQuestion 自动回答

```python
class AutotuneEventHandler:
    def __init__(self, log_path: Path, engine: Engine, session_id: str):
        self._log = open(log_path, "w", buffering=1)  # line-buffered
        self._engine = engine
        self._session_id = session_id
        self._start_time = time.monotonic()
        self._last_event_time = time.monotonic()
        self._stall_file = log_path.with_suffix(".stall")

    def on_event(self, event: Event) -> None:
        self._last_event_time = time.monotonic()
        # 清除 stall 状态
        if self._stall_file.exists():
            self._stall_file.unlink()
            self._write_log("RESUMED", "root", "事件恢复")

        # 按事件类型格式化输出
        match event.type:
            case "agent:ask_user":
                self._handle_ask_user(event)
            case "agent:start":
                ...
            case "llm:thinking:delta":
                ...  # 累积，在 llm:response:done 时完整输出
            case _:
                ...
```

#### 2. 日志格式设计

```
[00:00] [root]      📝 prompt: 使用 _通用作战筹划 技能，规划攻占岛屿的作战计划...
[00:05] [root]      🔧 GetSkillContent(skill_name="_通用作战筹划")
[00:06] [root]      📤 result: {"name": "_通用作战筹划", "content": "三阶段五步骤...（截断500字）
[00:07] [root]      🔧 Agent(prompt="步骤一：领会上级作战意图...", skill_id="")
[00:08] [agent:a1]  🚀 子智能体启动: 领会上级作战意图
[00:10] [agent:a1]  💭 thinking: 好的，我需要对任务中提到的每个子技能调用 GetSkillContent...
[00:11] [agent:a1]  📝 content: 开始执行步骤一，首先读取战场态势获取子技能。
[00:12] [agent:a1]  🔧 GetSkillContent(skill_name="战场态势获取")
[00:13] [agent:a1]  📤 result: {"name": "战场态势获取", "content": "...", "skill_tree": "...（截断500字）
[00:14] [agent:a1]  🔧 ListSkillTools(skill_id="default/战场态势获取")
[00:15] [agent:a1]  📤 result: {"skill_id": "default/战场态势获取", "tools": [...], "instruction": "本技能共有4个工具...（截断500字）
[00:16] [agent:a1]  🔧 RunSkillTool(skill_id="default/战场态势获取", tool_name="get_battlefield_overview", args={"area": "*"})
[00:17] [agent:a1]  📤 result: {"skill_id": "default/战场态势获取", "tool_name": "get_battlefield_overview", "result": {...}, "progress": "1/4...（截断500字）
...
[02:00] [agent:a1]  ⚠️ [STALL] 120秒无事件。最后事件: tool:result:done (RunSkillTool)
...
[05:30] [agent:a1]  ✅ 子智能体完成: 领会上级作战意图 (32 RunSkillTool, 48 turns, 330s)
[05:31] [root]      📤 result: ## 任务完成总结...（完整输出）
...
[15:00] [root]      ✅ 全部完成

================== 覆盖率报告 ==================
唯一工具函数: 108/113 = 96%
子智能体: 5 个 (全部成功)
总耗时: 15m00s
缺失函数 (5):
  - render_composite_situation_map
  - render_terrain_layer
  ...
结果已写入: workspace/0324-1500-xxxx/.agent/autotune_result.json
```

**格式规则：**
- 时间戳 `[MM:SS]` 从启动算起
- 发言者 `[root]` 或 `[agent:XX]`（XX 取 agent_id 前 6 位或步骤描述）
- thinking 和 content **完整输出**（多行缩进对齐）
- tool result 截断至 500 字（完整内容在 JSONL）
- emoji 前缀区分类型：💭 thinking, 📝 content, 🔧 tool call, 📤 result, 🚀 spawn, ✅ done, ❌ error, ⚠️ stall, ❓ ask

#### 3. 卡住检测

不用额外线程。利用 `asyncio` 的特性：

```python
async def _stall_watchdog(self):
    """后台协程，每 30 秒检查一次"""
    while self._running:
        await asyncio.sleep(30)
        elapsed = time.monotonic() - self._last_event_time
        if elapsed > 120 and not self._stall_file.exists():
            self._write_log("STALL", "system",
                f"[STALL] {elapsed:.0f}秒无事件。最后: {self._last_event_desc}")
            self._stall_file.write_text(json.dumps({
                "elapsed": elapsed,
                "last_event": self._last_event_desc,
                "timestamp": datetime.now().isoformat(),
            }))
```

Claude Code 检测卡住：
```bash
# 快速检查
test -f logs/autotune.stall && echo "STALLED" || echo "OK"
# 或 grep 日志
grep "\[STALL\]" logs/autotune.log
```

#### 4. AskUserQuestion 自动回答

```python
def _handle_ask_user(self, event: Event):
    agent_id = event.payload.get("agent_id", "")
    question = event.payload.get("question", "")
    self._write_log("ASK", f"agent:{agent_id[:6]}",
        f"❓ 子智能体提问: {question}")

    answer = "按照当前情况自行决定"
    self._write_log("ANSWER", "autotune",
        f"💬 自动回答: {answer}")

    self._engine.answer_agent_question(
        self._session_id, agent_id, answer
    )
```

#### 5. 断点续调

利用 Engine 已有的 `rewind()` + `chat()` 机制：

```python
if args.session:
    # 加载已有 session
    session_id = args.session
    checkpoints = engine.list_checkpoints(session_id)
    if args.checkpoint:
        # 倒回到指定检查点
        await engine.rewind(session_id, args.checkpoint)
    # 在已有 session 上追加新消息
    response = await engine.chat(session_id, args.prompt)
else:
    # 新建 session
    session_id = engine.create_session(intent=args.prompt[:60])
    response = await engine.chat(session_id, args.prompt)
```

**使用场景：** 步骤一到三已通过，改了步骤四提示词，断点续调：
```bash
# 先查看检查点
python -m blade_agent.autotune --session 0324-1500-xxxx --list-checkpoints

# 从检查点续调
python -m blade_agent.autotune \
  --session 0324-1500-xxxx \
  --prompt "继续执行步骤四和步骤五" \
  --log logs/autotune-iter2.log
```

#### 6. 覆盖率评估

执行结束后自动运行，复用现有 `evaluate.py` 的逻辑：

```python
def _generate_report(self, session_id: str) -> dict:
    """从 session JSONL 计算覆盖率，写入 result.json"""
    # 复用 evaluate.py 的 extract_tool_calls 逻辑
    ...
    result = {
        "session_id": session_id,
        "unique_tools": len(tool_names),
        "coverage_pct": coverage,
        "missing_tools": sorted(missing),
        "subagent_stats": [...],
        "duration_s": elapsed,
    }
    # 写 JSON
    result_path = workspace / session_id / ".agent" / "autotune_result.json"
    result_path.write_text(json.dumps(result, ensure_ascii=False, indent=2))
    # 写日志摘要
    self._write_coverage_summary(result)
    return result
```

## 文件清单

| 文件 | 作用 |
|------|------|
| `core/src/blade_agent/core/autotune.py` | 主模块：AutotuneEventHandler + CLI 入口 |
| `core/src/blade_agent/core/__main_autotune__.py` | `python -m blade_agent.autotune` 入口 |

不需要新模块——一个文件搞定。日志写文件，评估逻辑内联，卡住检测用 asyncio 协程。

## 流式事件处理策略

关键问题：thinking 和 content 是流式 delta 事件，但日志要完整输出。

**策略：累积 delta，在完成时一次性输出**

```python
# 状态
self._thinking_buffer: dict[str, list[str]] = {}  # loop_name → chunks
self._content_buffer: dict[str, list[str]] = {}

def on_event(self, event):
    match event.type:
        case "llm:thinking:delta":
            ln = event.payload.get("loop_name", "root")
            self._thinking_buffer.setdefault(ln, []).append(
                event.payload.get("content", ""))

        case "llm:content:delta":
            ln = event.payload.get("loop_name", "root")
            self._content_buffer.setdefault(ln, []).append(
                event.payload.get("content", ""))

        case "llm:response:done":
            ln = event.payload.get("loop_name", "root")
            agent_label = self._loop_name_to_label(ln)

            # 输出累积的 thinking
            thinking = "".join(self._thinking_buffer.pop(ln, []))
            if thinking:
                self._write_log("THINK", agent_label, f"💭 thinking: {thinking}")

            # 输出累积的 content
            content = "".join(self._content_buffer.pop(ln, []))
            if content:
                self._write_log("CONTENT", agent_label, f"📝 content: {content}")
```

## 测试策略

需求 6 要求用 qwen3.5-27b 实跑 5 轮验证。这是集成测试，不是单元测试。

验证项：
1. runner 能正常启动和退出
2. 日志格式正确，`tail -f` 体验好
3. AskUserQuestion 自动回答不卡死
4. 卡住检测工作（可通过故意设置短超时验证）
5. 覆盖率报告准确
6. 断点续调功能可用
