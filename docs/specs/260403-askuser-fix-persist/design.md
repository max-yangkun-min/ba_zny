# 技术设计

## 架构概览

新增 `AskUserAnswerEntry` 类型，遵循现有 `ArtifactEntry` / `PlanningEnterEntry` 模式，将 AskUserQuestion 的回答状态存储为独立的 UI-only entry。`MessageEntry` 完全不动，LLM 数据路径零侵入。

## 核心设计

### 新增 AskUserAnswerEntry

```python
class EntryKind(str, Enum):
    # ...existing...
    ASK_USER_ANSWER = "ask_user_answer"

class AskUserAnswerEntry(_EntryBase):
    kind: Literal[EntryKind.ASK_USER_ANSWER] = EntryKind.ASK_USER_ANSWER
    data: dict[str, Any]
    # data = {
    #   "tool_call_id": "xxx",
    #   "selections": {"0": [1, 2]},
    #   "custom": {"1": "自定义文本"},
    # }
```

- 加入 `UI_VISIBLE_KINDS` → 前端可见
- **不**加入 `LLM_CONTEXT_KINDS` → LLM 不可见
- 加入 `Entry` Union → JSONL 反序列化支持

### 数据流

```
用户点击"确认"
  → 前端: onAnswer(text, toolCallId, answerData)
  → socket.emit("chat:send", { message, askuser_answer: { tool_call_id, selections, custom } })
  → 后端 engine.chat():
      1. conv_log.append_entry(AskUserAnswerEntry(data=askuser_answer))
      2. conv_log.append_message({"role": "user", "content": text})
  → 前端历史加载: build_ui_context() 返回 AskUserAnswerEntry
  → 前端按 tool_call_id 匹配到 AskUserQuestion 工具调用，回显选项
```

### answered 状态推导

前端在历史加载时，收集所有 `ask_user_answer` entry 的 `tool_call_id`，构建 `Set<string>`。渲染 AskUserQuestion 时：

- `toolCallId in answeredSet` → answered，从对应 entry 的 data 回显选项
- `toolCallId not in answeredSet && sessionStatus === "waiting_for_input"` → 可作答
- `toolCallId not in answeredSet && sessionStatus !== "waiting_for_input"` → disabled（终态）

### submitted 状态 + 失败恢复

AskUserQuestionBlock 新增 `submitted` 本地状态：
- 点击确认 → `setSubmitted(true)`，按钮显示 loading spinner
- `sessionStatus` 变为 `failed`/`interrupted` → `setSubmitted(false)`（useEffect）

## 需要修改的文件

### 后端

| 文件 | 改动 |
|------|------|
| `entries.py` | 新增 `ASK_USER_ANSWER` EntryKind + `AskUserAnswerEntry` 类；加入 Entry Union、UI_VISIBLE_KINDS |
| `session.py` | `build_ui_context()` 处理 ASK_USER_ANSWER kind（输出 data 字段） |
| `engine.py` | `chat()` 接收 `askuser_answer` 参数，在 user message 之前存 AskUserAnswerEntry |
| `socketio_handlers.py` | `chat:send` 提取 `askuser_answer` 并透传给 engine.chat() |

### 前端

| 文件 | 改动 |
|------|------|
| `AskUserQuestionBlock.tsx` | 新增 `submitted` 状态 + loading；新增 `answerData` prop 派生选项回显；`onAnswer` 签名加 toolCallId + answerData；失败恢复 |
| `ToolCallBlock.tsx` | `onAnswer` 透传 toolCallId；透传 answerData + sessionStatus |
| `AssistantTurnBlock.tsx` | `onAnswer` 签名更新；透传 answerData map |
| `MessageList.tsx` | 从 messages 中收集 `ask_user_answer` entries 构建 answeredMap；传递给 AssistantTurnBlock |
| `ChatView.tsx` | `onAnswer` 回调传递 metadata 到 socket.send() |
| `socket.ts` | `send()` 支持 `askuserAnswer` 参数 |
| `session-store.ts` | 历史加载时提取 `ask_user_answer` kind entries |
| `schemas/message.ts` | ChatMessage 类型新增可选 `kind` 和 `data` 字段支持 |

## 测试策略

1. 点击确认 → 按钮立即 loading + disabled
2. session 失败/中断 → submitted 重置，可重新提交
3. 刷新页面 → 已回答问题高亮选中选项，无确认按钮
4. 自定义"其他"回答 → 刷新后正确回显
5. 同 session 多个 AskUserQuestion → 只有最新未回答的显示按钮
6. `build_llm_context()` 不含 AskUserAnswerEntry 数据
7. 流式和历史加载渲染一致
