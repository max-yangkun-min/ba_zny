# 实施计划

- [x] 1. 先补齐投影契约 parity
  - 对齐 Python history、TS history 与 TS live 的 post-chat follow-up/成果、native fold、compaction 完整字段
  - 用现有 Python/TypeScript parity 测试矩阵覆盖新增字段；此项通过前不实现 endpoint
  - _需求：3_

- [x] 2. 新增权威 projected-turn 分页 API
  - 复用补齐后的 Python `ProjectionBuilder.from_history()`，按稳定 turn-id anchor 切页
  - 基于同一 branch tip 返回独立 current mode
  - 新增按 raw 原始顺序的 normalized command log endpoint
  - 保持旧 raw messages 接口不变
  - _需求：1、3、4、5_

- [x] 3. 在 agent-client 定义分页契约与共享 reducer
  - 新增 `SessionTurnsPage` 与 `getSessionTurnsPage()`
  - 实现 prependOlder/replaceWindow 与 nullable cursor
  - 明确 live/mode/request revision，拆开排序坐标与内容新鲜度
  - 补 reducer 与资源测试、公共 API 报告
  - _需求：1、3、4、5_

- [x] 4. 让 SDK AgentSession 使用 projected pages
  - bootstrap/terminal/reconnect/rewind 接入 epoch 与 authoritative replace
  - 暴露 has older/loading older/load older
  - 并行恢复 normalized command log，不阻塞 recent page 安装
  - _需求：2、3、4、5_

- [x] 5. 让 agent-react ChatSurface 自动加载更早历史
  - AgentChat 向内部 MessageList 传加载状态；LlmChat 不暴露分页 REST 契约
  - SDK 实际滚动容器加入 sentinel、显式 underfill 与稳定 turn anchor
  - 处理失败重试且不产生未处理 rejection
  - _需求：2、5_

- [x] 6. 让内置 Web 使用同一分页模型
  - session store 和 terminal/reconnect/rewind 统一走 authoritative replace
  - normal/lite/developer 共享状态语义，各自适配真实 scroller 和 anchor
  - 不改变其它全量历史消费者
  - _需求：1、2、3、4、5_

- [ ] 7. 完整验证与交付
  - [x] Python、agent-client、agent-react、Web normal/lite/developer/event bridge
  - [x] workspace typecheck、Biome、API 报告、三通道 parity、长历史首屏边界
  - [ ] 替代 PR 的提交、推送与 babysit
  - 提交推送、新建 PR并 babysit 到 review 真正终态
  - _需求：全部_
