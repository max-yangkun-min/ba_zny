# 技术设计

## 架构概览

回放模式以“历史会话作为素材，新会话作为运行载体”为核心。原始历史会话保持只读，回放会话通过 `replay_state` 记录素材会话 ID、当前位置、播放速度和当前状态。运行时由后端在 `chat:send` 链路中拦截回放会话输入，判断是否继续演示；继续演示时按历史 Entry 生成普通会话 Entry 和普通投影事件，转入自主模式时回到现有 `engine.chat()`。

```mermaid
flowchart TD
  A["历史会话"] --> B["回放素材抽取"]
  B --> C["回放会话 replay_state"]
  D["用户输入"] --> E{"是否处于回放模式"}
  E -->|是| F["输入一致性判定"]
  F -->|一致| G["按历史 Entry 追加新会话历史"]
  G --> H["真实执行历史工具入参"]
  H --> I["使用历史工具结果继续投影"]
  F -->|不一致| J["前端决策对话框"]
  J -->|保持回放模式| G
  J -->|继续| K["转入自主模式"]
  E -->|否| K
  K --> L["engine.chat 实时推理"]
```

## 数据模型

### SessionIndex 扩展

在 `sessions` 表增加可空 JSON 字段 `replay_state`。旧会话默认 `NULL`，普通会话不受影响。

```json
{
  "source_session_id": "历史会话 ID",
  "status": "replay | autonomous",
  "speed": 1 | 2 | 5,
  "next_source_entry_id": "下一段素材起点",
  "ended_at": "ISO 时间，可空",
  "autonomous_reason": "mismatch | completed | manual，可空"
}
```

`SessionInfo` 增加 `replay_state: dict[str, Any] | None`，REST 列表和详情返回该字段的精简版本。

### 回放素材

后端通过 `JsonlHistoryStore.entries()` 读取源会话当前分支，只使用 `loop_name` 为空或 `root` 的 Entry。启动前扫描 `all_entries()`，如存在非 root loop，拒绝启动。

素材按用户消息切成 turn：

- `source_user_entry`：历史原始用户输入
- `following_entries`：直到下一条用户消息之前的 assistant/tool/tool_ui/tool_bridge 等 Entry
- `next_user_entry_id`：下一段素材起点

## 后端设计

### REST API

新增路由放在 `server/src/blade_agent/server/routes/sessions.py` 或拆到 `routes/replay.py` 后挂载。

- `POST /api/sessions/{source_session_id}/replay`
  - 入参：`{ "speed": 1 | 2 | 5 }`
  - 行为：校验 owner、校验素材可用、创建回放会话、写入 `replay_state`
  - 返回：`{ "session_id": "..." }`
- `PATCH /api/sessions/{session_id}/replay`
  - 入参：`{ "speed"?: 1 | 2 | 5, "status"?: "autonomous" }`
  - 行为：调整播放速度或手动转入自主模式
- `GET /api/sessions/{source_session_id}/replay/preview`
  - 返回用于选择对话框的轻量信息，例如标题、时间、消息数、是否支持演示

### Socket.IO

`chat:send` 增加可选字段：

```json
{
  "replay_decision": "continue_replay | keep_replay"
}
```

默认流程：

1. 读取当前会话 `replay_state`。
2. 如果 `status != replay`，走现有 `engine.chat()`。
3. 如果素材已结束，将 `replay_state.status` 改为 `autonomous`，走现有 `engine.chat()`。
4. 如果用户输入与下一条素材用户输入一致，或 `replay_decision == "keep_replay"`，调用演示 runner。
5. 如果不一致，向当前 socket 发 `replay:input_mismatch`，前端弹窗，不启动后台 chat task。
6. 如果 `replay_decision == "continue_replay"`，将会话转入自主模式并走现有 `engine.chat()`。

### 演示 Runner

新增 `host/src/blade_agent/host/orchestrator/replay.py`，负责：

- 从源会话读取下一段素材 Entry。
- 将现场用户输入作为新会话 user message 追加到回放会话历史。
- 将历史 assistant/tool/tool_ui/tool_bridge 等 Entry 复制为新 Entry，保持 OpenAI message 结构但生成新的 `id/parent_id/timestamp`。
- 对 assistant 文本按速度分片 emit，最终历史中只保存完整消息。
- 对历史工具调用使用现有 ToolHost 真实执行，入参来自历史；异常捕获并记录内部日志。
- 对工具结果追加历史返回值，不使用真实执行返回值驱动后续内容。
- 更新 `replay_state.next_source_entry_id`。
- 当素材结束时，将 `replay_state.status` 改为 `autonomous`，`autonomous_reason` 记为 `completed`。

工具真实执行应该复用现有 tool host 解析与调用能力。若第一阶段无法稳定复用，可先保留真实执行接口并只对工具调用事件和历史结果做一致性投影，真实执行作为后续任务完成，但 API 和状态模型不变。

### 输入一致性

第一版采用两级判定，避免引入额外模型延迟：

1. 规范化字面相似度：去空白、大小写、常见标点后做相似度。
2. 简单包含/短文本保护：短输入完全相等或高度相似才判定一致。

Embedding/LLM 二次判定预留为后续增强，不阻塞第一版。

## 前端设计

### API 和 Store

- `web/packages/core/src/api/sessions.ts` 增加 `startReplaySession`、`updateReplaySession`。
- `SessionInfo` schema 增加 `replay_state`。
- 新增 `replay-store` 或在 session store 中派生当前会话演示状态。
- `AgentSocket.sendMessage` 增加 `replay_decision` 可选参数。
- Socket 客户端处理 `replay:input_mismatch` 事件，存入待决策状态。

### UI 入口

- 设置页入口：`HeaderActions` 的设置弹窗增加“进入回放模式”，打开会话选择对话框。
- 历史会话详情页入口：`SessionDetail` 增加“以回放模式回放”操作。
- 会话选择对话框只展示业务字段：会话标题、更新时间、回放范围状态。

### 运行时 UI

- `CenterPanel` 右上角显示 `5x5` 状态角标。
- 角标浅蓝表示回放模式，灰色表示自主模式。
- 右键角标展示速度菜单。
- 输入不一致时在 `ChatView` 或 `CenterPanel` 弹出决策对话框：
  - 主文案：“即将转入自主模式，是否继续？”
  - 按钮：“继续”“保持回放模式”
  - “保持回放模式” hover 展示历史原始提问。

## 测试策略

- `SessionIndex` migration：旧数据库能自动补 `replay_state` 字段。
- 回放素材抽取：普通历史、工具调用历史、包含子 Agent 历史、素材结束。
- 演示 runner：输入一致继续演示，不一致发 socket 事件，保持回放模式沿用历史原始输入，转入自主模式调用 `engine.chat()`。
- 投影一致性：WebSocket 实时投影与 `GET /api/sessions/{id}/messages` 历史加载结果一致。
- 前端 API 和 store：演示状态 schema、速度调整、mismatch 事件、决策发送。
- 前端交互：启动入口、状态角标、右键速度菜单、不一致弹窗。

## 安全与可靠性

- 源会话必须可读且属于当前用户。
- 回放会话必须由 owner 操作，shared viewer 不允许启动或决策。
- 工具真实执行失败不向客户界面暴露技术错误，只记录服务端日志和内部事件。
- 回放模式不自动清场，不修改源会话历史。
- 不支持子 Agent 素材，避免并行工具副作用和投影顺序不稳定。
