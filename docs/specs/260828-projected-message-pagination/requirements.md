# 需求文档

## 简介

长对话当前通过 `/api/sessions/{id}/messages` 一次返回完整 raw history，浏览器再投影并渲染全部消息，首屏等待和内存开销随对话长度增长。本功能在不改变旧接口的前提下，新增按权威 `TurnProjection` 分页的聊天历史契约：首屏只取最近一页，向上滚动时加载更早页，WebSocket 流式结果与 REST 历史保持一致。

## 需求

### 需求 1 - 快速显示最近消息

**用户故事：** 作为长对话用户，我想先看到最近的消息，以便无需等待完整历史下载和渲染。

#### 验收标准

1. 当打开存在超过一页投影 turn 的会话时，聊天界面应该只请求并展示最近一页。
2. 当会话不超过一页时，聊天界面应该一次展示全部历史，并标记没有更早页。
3. 分页响应中的 turn 应该保留完整历史投影产生的全局 `sequence`，不得按页从 1 重新编号。

### 需求 2 - 从新往旧自动加载

**用户故事：** 作为查看历史的用户，我想在滚动到顶部附近时自动加载更早消息，以便连续阅读完整对话。

#### 验收标准

1. 当 normal、lite、developer 或 SDK ChatSurface 的顶部加载标记进入视口且存在更早页时，客户端应该请求 `nextBefore` 指向的一页。
2. 加载更早页后，客户端应该保持用户当前阅读位置，不得跳到列表底部。
3. 当首屏内容不足以滚动时，顶部标记应该继续自动加载，直到内容可滚动或历史耗尽。
4. 当分页请求失败时，现有消息应该保留，后续再次触发时可以重试，且不得产生未处理 Promise rejection。

### 需求 3 - 历史与实时一致

**用户故事：** 作为聊天用户或 SDK 接入方，我想让历史加载和实时消息得到相同结果，以便消息、工具状态和交互状态不会在滚动或重连时回退。

#### 验收标准

1. Server 应该使用通过 Python history、TS history 与 TS live terminal parity 测试的 `ProjectionBuilder` 对完整可见历史投影，然后再分页。
2. 当页边界落在 tool owner/result、child pause、ask answer、follow-up、native provider assistant fold、context 或 compaction 的 raw entries 之间时，返回的投影仍应该与完整历史投影完全一致。
3. 合并一页时，同一 `turn_id` 只能保留一个 turn；加载请求期间到达的实时更新应该优先于该请求返回的旧快照。
4. rewind、checkout 或重连的权威替换应该使旧分页请求失效，不得混合两条时间线。

### 需求 4 - 分页外会话状态

**用户故事：** 作为聊天用户或 SDK 宿主，我想让当前模式和历史页面命令不受展示分页影响，以便下一次发送和宿主页面恢复正确。

#### 验收标准

1. 每个最新页响应应该独立返回完整历史的 `currentMode`。
2. 当历史请求期间发生实时或本地 mode 更新时，客户端不得用请求快照覆盖该更新。
3. SDK 应该通过独立请求按 raw history 原始顺序恢复 normalized commands；display page 不得携带或重复传输完整 command 历史。
4. 累计型 command 应按原始顺序逐条恢复，不得按 action 折叠。

### 需求 5 - SDK 与兼容性

**用户故事：** 作为 SDK 接入方，我想使用与内置 Web 相同的分页数据契约，以便 ChatSurface 不再全量加载且行为一致。

#### 验收标准

1. `agent-client` 应该公开 projected history page 类型与 `AgentSession.loadOlderHistory()`/`hasOlderHistory` 状态，且 `nextBefore: string | null` 是唯一分页真值。
2. `agent-react` ChatSurface 应该使用该能力自动加载更早页。
3. 旧 `/api/sessions/{id}/messages` raw 接口、`getSessionTurns()` 和 share/debug 等全量消费者应该保持原行为；不得增加 SDK/Server 版本校验。

## 非目标

- 本功能不改变底层 JSONL/数据库历史存储，也不承诺 Server 只读取一页 raw entries；首期优化网络传输、浏览器投影和渲染量。
- 本功能不分页公开分享、导出、反馈定位、调试日志或 Software Factory 的一次性历史分析入口。
- 本功能不新增向前兼容协商、版本握手或环境变量。
