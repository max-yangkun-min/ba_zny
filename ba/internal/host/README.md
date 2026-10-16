# Go host

Go host 承接会话与历史的领域能力，runner 负责主执行循环。

切分原因见[运行时拆分决策](../../../docs/specs/260929-agent-runtime-split/design.md)。
当前实现从本目录源码查起，公开入口边界见 [server 的说明](../server/README.md)。
