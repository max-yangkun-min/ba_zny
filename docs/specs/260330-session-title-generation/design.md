# 技术设计文档

## 架构概览

会话标题自动生成复用现有 session `intent` 字段和 `session:status` 推送链路，不新增前端专用接口。

```mermaid
sequenceDiagram
    participant User as 用户
    participant Web as Web / TUI
    participant Engine as Engine.chat()
    participant LLM as 标题生成 LLM
    participant Index as SessionIndex
    participant Server as socketio_handlers
    participant UI as Session Store / UI

    User->>Web: 发送第一条消息
    Web->>Engine: chat(session_id, message)
    Engine->>Engine: agent_loop() 获取首轮助手输出
    Engine->>LLM: _generate_session_title(first_input, first_output)
    LLM-->>Engine: 短标题
    Engine->>Index: update_intent(session_id, title)
    Engine-->>Server: chat() 返回
    Server->>UI: session:status { intent }
    UI->>UI: updateSessionIntent()
    UI-->>User: 历史栏 / 下拉 / Header 显示新标题
```

## 修改的文件清单

| 文件 | 修改类型 | 说明 |
|------|---------|------|
| `core/src/blade_agent/core/engine.py` | 修改 | 在 `chat()` 首轮完成后触发标题生成；新增标题清洗、截断、fallback 辅助函数 |
| `core/src/blade_agent/core/session.py` | 复用 | 通过 `update_intent()` 持久化标题并刷新 `updated_at` |
| `server/src/blade_agent/server/socketio_handlers.py` | 复用 | `chat()` 结束后发送带最新 `intent` 的 `session:status` |
| `web/packages/core/src/stores/session-store.ts` | 复用 | 消费 `session:status.intent` 并更新本地 session 列表 |
| `web/apps/web/src/components/session/SessionListItem.tsx` | 复用 | 历史对话列表展示 `session.intent` |
| `web/apps/web/src/components/session/SessionDropdown.tsx` | 复用 | 会话下拉菜单展示 `session.intent` |
| `web/apps/web/src/components/layout/GlobalHeader.tsx` | 复用 | Header 中部展示当前会话标题 |
| `tests/test_session_title_generation.py` | 新增/修改 | 覆盖标题生成、跳过重生成、失败 fallback 三条核心路径 |

## 详细设计

### 1. 触发时机：`Engine.chat()` 首轮完成后

标题生成逻辑放在 `Engine.chat()` 内部，理由：

- 这里可以同时拿到第一次用户输入和第一次助手输出
- 这里已经有 session 状态更新和事件发射能力
- 不需要额外新增后处理任务或前端回调

核心判断：

```python
should_generate_title = not history and not session_info.intent
```

语义：

- `not history`：当前发送前会话还没有历史消息，说明这是首轮
- `not session_info.intent`：当前 session 还没有标题

执行顺序：

1. 先正常执行 `agent_loop()` 获取首轮助手输出
2. 主回复成功返回前，调用 `_generate_session_title()`
3. 若生成到有效标题，则调用 `_index.update_intent()`

### 2. 标题生成函数：`_generate_session_title()`

函数签名：

```python
async def _generate_session_title(
    *,
    session_id: str,
    first_user_input: str,
    first_assistant_output: str,
    session_path: str,
    session_name: str,
) -> str:
```

实现要点：

- 输入来源固定为首轮 user / assistant 文本
- 送模型前先调用 `_clip_title_source()` 做长度截断和空白归一化
- Prompt 明确包含：
  - `第一次用户输入`
  - `第一次助手输出`
- 系统提示词要求模型只返回一个简短标题

实际调用：

```python
response = await chat_completion(
    self._profile,
    [
        {"role": "system", "content": _SESSION_TITLE_SYSTEM_PROMPT},
        {"role": "user", "content": prompt},
    ],
    session_id=session_id,
    session_path=f"{session_path}/title",
    session_name=f"{session_name}-title",
)
```

说明：

- 标题生成本身也是一次独立 LLM 调用
- trace / session_path 追加 `/title`，方便可观测性区分主对话与标题生成

### 3. 标题清洗与 fallback

标题相关辅助函数集中放在 `engine.py` 中：

#### 3.1 `_clip_title_source(text, limit=800)`

- 把多行文本压成单行
- 去掉多余空白
- 超长时截断

#### 3.2 `_fallback_session_title(first_user_input)`

- 标题生成失败时使用第一次用户输入作为降级标题
- 同样经过空白归一化和最大长度截断

#### 3.3 `_normalize_session_title(raw_title, fallback="")`

清洗规则：

- 取第一行
- 去掉 `标题:` / `title:` 前缀
- 去掉引号、书名号、括号等外层包裹
- 合并连续空白
- 去掉结尾句号、逗号、冒号、分号等标点
- 清洗后为空则返回 fallback

长度规则：

- 中文标题上限：`16`
- 非中文标题上限：`40`

### 4. 持久化：复用 `SessionIndex.update_intent()`

标题生成成功后直接调用：

```python
self._index.update_intent(session_id, generated_title)
```

`SessionIndex.update_intent()` 负责：

- 更新 `sessions.intent`
- 同步更新 `updated_at`
- 持久化到 SQLite

优点：

- 不新增 schema
- 不改动前端 `SessionInfo` 类型
- 刷新页面后标题仍能从后端拉取

### 5. 前端联动：复用 `session:status`

无需新增 WebSocket 事件。

当前服务端在 `chat:send` 的 finally 阶段已经会发送：

```python
await sio.emit(
    "session:status",
    {
        "session_id": session_id,
        "status": session.status.value,
        "intent": session.intent,
    },
    room=session_id,
)
```

因此链路天然成立：

1. `Engine.chat()` 内更新 `intent`
2. `socketio_handlers.py` 读取最新 session
3. `session:status` 把新 `intent` 下发前端
4. `session-store.ts` 调用 `updateSessionIntent(session_id, intent)`
5. 所有读取 `session.intent` 的 UI 自动刷新

### 6. UI 消费点

当前无需新增前端状态字段，已有组件直接消费 `session.intent`：

- `SessionListItem.tsx`
- `SessionDropdown.tsx`
- `GlobalHeader.tsx`

占位文案保持不变：

- 无标题时历史对话项显示“新会话”
- 无活跃会话时 Header 显示 `Blade`

### 7. 测试策略

核心测试文件：`tests/test_session_title_generation.py`

覆盖场景：

1. **首轮生成成功**
   - `engine.create_session()` 无标题
   - 首轮 `chat()` 完成后触发标题生成
   - 断言标题 prompt 同时包含第一次用户输入和第一次助手输出
   - 断言 `engine.get_session(session_id).intent` 为清洗后的模型标题

2. **已有标题不重生成**
   - `create_session("已有标题")`
   - 后续 `chat()` 不应调用标题生成 LLM
   - 断言 `intent` 保持不变

3. **标题生成失败 fallback**
   - mock `chat_completion` 抛错
   - 主 `chat()` 仍返回首轮助手输出
   - 断言 `intent == _fallback_session_title(first_input)`

## 已知限制

1. 标题只基于首轮问答，不会根据后续多轮内容重写
2. fallback 标题来自第一次用户输入，不一定像模型生成标题那样概括完整
3. 标题长度被强截断，极端情况下可能损失部分语义

## 安全与稳定性

- 标题生成失败不会让主对话失败
- 不新增外部写接口，不改变权限模型
- 仅复用现有 session 持久化和 UI 更新链路，改动面较小
