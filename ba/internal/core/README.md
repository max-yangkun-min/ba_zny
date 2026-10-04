# core

本目录当前只有这份说明，没有 Go 协议或循环实现，不是待补齐的 Python `core` 一对一迁移骨架。

当前所有权：

- `../runner/`：Go 智能体循环、Context 投影决策、压缩、工具分发与持锁事件写入
- `../host/`：Go 历史读取、历史投影与会话领域服务
- `../server/`：Go HTTP/WebSocket 入口与保留 Python 业务路由的转发边界
- 仓库 `core/src/blade_agent/core/`：Python 协议、类型与现存 Python 消费者所需契约；不能因主循环已迁 Go 就整层删除

运行时拆分见 [设计与实现记录](../../../docs/specs/260929-agent-runtime-split/design.md)。新增代码放到真实领域 owner，不以本目录存在为迁移目标。
