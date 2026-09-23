# 会话列表刷新与整理占位收尾（#2797）

## 现状

一批 `session:created` 事件应触发一轮在途刷新和最多一轮尾随对账。每轮同时失效首页侧栏、移动端抽屉和聊天分组三个查询，因此两轮对应六次失效；原断言中的四次漏算了聊天分组。测试改为核对三个消费方各失效两次，保持实际产品行为。

`chat:compact` 的 Socket ack 在服务端 `wait=False` 时只会返回 `accepted`；整理结束由 `compaction:end/error/abort` 事件通知。原测试把 ack 写成 `completed`，与协议不符。客户端收到 `accepted` 后继续占位，收到终态事件再清除；收到 `error`、`skipped` 等未接受结果时立即清除，避免无法再次发送消息。传输错误也继续清除。

内置 Web 与 `agent-client` 的 `AgentSession` 按同一规则处理 ack。服务端在 `accepted` 后遇到整理器异常、且整理器尚未发出终态事件时，补写失败记录并发出一次不含异常原文的 `compaction:error`；整理器已发 error 时以相同 ID 补写历史而不重复广播。已发 start 的异常复用该 ID；取消则写入 interrupted 历史记录并发出（或复用整理器已发出的）abort，刷新后仍显示同一张已中断卡片。摘要、内联归档和截断路径都先提交归档，再写成功历史；归档提交失败不会留下可选的“成功”分支。历史存储本身不可写时仍尽力发事件，让当前界面可恢复。

## 验证

- `event-bridge.test.ts` 全文件 53 项通过，覆盖批量刷新、接受后的终态事件、拒绝后的占位回滚。
- SDK `agent-session.test.ts` 全文件 80 项通过，新增历史取消投影用例 1 项通过；服务端手动整理、取消与流式/历史一致性测试共 31 项通过，包含终态事件去重、开始前取消和归档失败后的历史分支一致性。
- Web TypeScript、Biome 和 Python Ruff 检查通过。
