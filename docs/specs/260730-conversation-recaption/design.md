# 技术设计

## 架构概览

主智能体正常完成用户主动发起的根会话回答后，Engine 异步复用本轮实际 LLM 上下文和请求配置，追加一条临时 user message，并只提供 `submit_conversation_followup` 工具。

模型一次提交可选标题、可选 Recap 和三个推荐。标题写入会话索引；Recap、推荐和自动标题生成标记作为独立附注写入 JSONL。附注不进入对话树。Server 只保存和转发事实，前端根据最后一条真实消息判断是否展示。

```mermaid
sequenceDiagram
    participant U as 用户
    participant W as Web
    participant C as 前端 SDK
    participant A as 主智能体
    participant F as 整理调用
    participant H as JSONL

    U->>W: 发送消息
    W->>C: 乐观用户消息
    C->>C: 追加用户消息，旧 followup 自然失效
    A-->>W: 正常回答完成
    A->>F: 现有上下文 + 临时 user + 单一工具
    F-->>A: 标题 / Recap / 推荐
    A->>H: 追加 post_chat_followup
    A-->>C: 转发 followup 事件
    C->>C: 仅接受最后一条消息对应结果
    C-->>W: 展示 Recap 和推荐
```

## 后端设计

### 触发条件

仅当以下条件同时满足时排队：

- 有用户可见消息；
- 根智能体正常完成；
- 不是 headless、后台唤醒、内部提醒或子智能体；
- 状态为 `completed`。

整理任务不阻塞 `chat:end`。失败只记录日志。

### 模型调用

使用 `ContextBuilder.build_llm_context()` 的当前分支结果，追加一条临时 user 指令。模型只获得一个结构化工具：

```json
{
  "title": "可选，仅首次需要",
  "recaption": "一句结果，允许为空",
  "suggestions": ["推荐一", "推荐二", "推荐三"]
}
```

标题、Recap 和推荐分别做长度、数量、非空和去重校验。调用复用主回答实际模型与请求配置，不单独设置思考开关。

### 标题写入

排队时，如果会话标题为空且 JSONL 中没有成功自动标题标记，则工具 schema 要求标题。

结果返回后执行条件更新：

```sql
UPDATE sessions
SET intent = :title
WHERE id = :session_id
  AND (intent IS NULL OR trim(intent) = '')
```

更新成功后，在 JSONL followup 事件中记录 `auto_title_generated: true`。后续即使标题被清空，也不再自动生成。并发手动改名会使条件更新失败，因此不会被覆盖。

### JSONL 事件

有效结果追加为：

```json
{
  "kind": "post_chat_followup",
  "loop_name": "root",
  "data": {
    "assistant_entry_id": "回答 ID",
    "recaption": "一句结果",
    "suggestions": ["推荐一", "推荐二", "推荐三"],
    "auto_title_generated": true
  }
}
```

`auto_title_generated` 仅在本次成功写入标题时出现。标题成功但推荐无效时仍可写入只含标题标记的事件；客户端忽略没有三个推荐的事件。

写 followup 前重新读取当前根用户和助手消息。若用户已经继续对话，Recap 和推荐不再写入；标题仍按独立条件规则处理。Server 不保存版本号、不删除旧事件，也不广播清除事件。

`post_chat_followup` 是不带 `parent_id` 的 JSONL 附注。HistoryStore 单独保存和读取它，不把它加入 `_by_id`、`branches`、`active_branch`、checkpoint 或 rewind 链。

## 传输与客户端设计

### 历史通道

`GET /sessions/{id}/messages` 返回当前消息链及 JSONL 附注。`agent-client` 的历史投影按 `assistant_entry_id` 将附注挂到目标回答。Web 只读取最后一条根消息上的 followup，因此后续用户消息无需额外清理状态。

### 实时通道

Engine 写入事件后广播 `session:post_chat_followup`。Socket Bridge 只做原始事件转发。客户端投影只在 `assistant_entry_id` 等于最新根智能体回答时接受结果。

不修改 Python ProjectionBuilder，不新增 REST 合成状态。

### 客户端展示

`agent-client` 只负责把历史或实时 followup 挂到引用的回答。Web 从当前最后一条根消息读取 followup；用户消息进入列表后，旧回答不再是最后一条，卡片自然消失。不维护 dismissal、发送中、重连、分支或 rewind 专用状态。

该能力作为第一方客户端内部行为使用，不写入公开 API 文档。`agent-react` 通用组件不增加 UI。

## Web 设计

正式 Web 从当前消息投影读取 followup，在最新根智能体回答下方、输入框上方展示：

- 可选的一句 Recap；
- 三个推荐按钮。

点击推荐会填入空草稿，或以换行追加到已有草稿末尾，并聚焦输入框；不会自动发送。

## 测试策略

### 后端

- 工具调用成功、缺失和参数非法；
- 标题条件写入、并发手动标题保护和自动标题标记；
- 只有正常用户根回答触发；
- 新用户消息使迟到 Recap/推荐不落盘；
- JSONL 事件不进入 LLM 上下文。

### 客户端

- 实时与历史投影一致；
- 新用户消息和本地发送清除旧结果；
- 迟到结果被忽略；
- 新用户消息后不展示旧结果。

### Web

- 最新回答展示；
- 空 Recap 仍展示推荐；
- 推荐填入或追加草稿；
- 发送后立即隐藏。

## 安全与可靠性

- 整理模型没有业务工具；
- 临时指令和工具调用不写入主对话；
- 结构化字段校验后才持久化和展示；
- JSONL 附注不改变对话树；
- 整理失败不改变主回答状态。

## 不采用的方案

- 不用 `session_extra_info` 保存对话分支事实；
- 不让 Server 维护展示状态或清理状态机；
- 不把临时 UI 能力扩展到公开 React SDK；
- 不保留定期标题刷新和自由文本回退。
- 不为装饰性 UI 建立分支一致性或发送失败恢复机制。
