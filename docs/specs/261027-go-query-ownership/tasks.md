# 实施与证据

- [x] Go root/child 连接器目录注入，Python 退出同名 Context，system guidance 保留。
- [x] Go 持锁准入会话复查，移除空 binding 协议和过时 Docker 夹具。
- [x] 定向 Go/Python 检查、公开协议未变；证据见 design.md。
- [ ] commit、非 draft PR、CI/review 闭环。

真实部署和并发容量压测不在本 PR 验收中，不以结构性减少请求推导容量数字。
