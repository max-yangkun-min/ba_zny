# 根回路作答事件补齐数据（#3071）

## 目标与协议

用户在根回路回答提问后，其他在线客户端应在本轮结束前看到所选答案。`loop:ask_user_answer` 保留已有 `loop_name`、`tool_call_id`，追加 `entry_id` 和 `answer_data`，与子回路事件一致。`entry_id` 使用 `ask_user_answer` 条目的落盘 id；`answer_data` 使用 `_build_askuser_answer_payload` 规范化后写入该条目的同一份数据。

## 路径与边界

- Python 根回路先落盘再发事件。`JsonlHistoryStore.append()` 返回落盘 id，可直接用于事件。
- SDK 的 `onAskUserAnswer` 已用上述字段产生 `ask_user_answer` 投影，`SessionState` 从该投影提取 `askAnswers`。内置 Web 的旧运行时消费同一投影，但原先只在加载历史时更新 `askAnswers`；实时收到作答投影时复用历史提取函数更新该状态。
- Go 的同名事件投影已读取 `entry_id` 和 `answer_data`；REST `/turns` 从落盘条目读取相同 id 和数据，因此无需修改 Go。
- 历史数据和既有事件字段不变。回放引擎从历史条目重新发出的事件属于独立路径，不在这次根回路在线作答修复范围内。

## 验证

后端测试对比根回路事件与落盘条目的 id、规范化数据；聊天一致性夹具用服务端同形事件重新生成 `ask-answered` 样本，移除 #3071 的差异登记，让 SDK 和内置 Web 的实时、历史、重连和纯流式检查直接比较 `askAnswers`。
