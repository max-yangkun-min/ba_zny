# Go core

新增 Go 代码按领域所有权归入负责的模块，模块边界见下方指引。

当前架构边界见[仓库指引](../../../AGENTS.md)，当时的切分取舍见
[运行时拆分决策](../../../docs/specs/260929-agent-runtime-split/design.md)。
Python `core` 继续为现存 Python 消费者提供协议与类型契约。
