# 模式切换事件关联历史条目

## 问题

`mode:change` 事件只有切换前后的模式，流式投影只能生成临时标记 ID。REST 历史使用落盘条目 ID；运行中进入会话或重连时，历史标记与缓冲重发的事件因此无法按 `turn_id` 合并。

## 设计

- `HistoryStore.append(mode_change)` 返回新条目 ID 后，生产者在紧随其后的 `mode:change` 事件中增加 `entry_id`。回放复制历史条目时使用**目标会话新写入**的 ID，而非来源会话的 ID。
- TypeScript、Python、Go 流式投影优先用 `entry_id` 作为标记 `turn_id` 和 `id`；旧事件缺少该字段时继续生成临时 ID。REST 历史投影保持原样。
- 两侧前端按 `turn_id` upsert。REST 已含该标记时，缓冲重发使用相同 ID 更新该条，不增加第二条；同内容但不同 ID 的真实切换仍各自保留。

事件只增加可选字段，`loop_name`、`from`、`to` 均不改变。不新增版本协商或部署配置。通过服务端事件测试、三种投影测试和两侧聊天一致性夹具验证。
