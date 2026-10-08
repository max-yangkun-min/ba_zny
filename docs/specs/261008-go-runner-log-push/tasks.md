# 实现与核验

| 任务 | 代码与核验 |
| --- | --- |
| 共享日志源与恢复 | runnerstream actor + RunnerLogReader；保留增量、缺帧、漏发布、独立队列/撤权测试 |
| 直接推送与 ACK | Socket.IO runner 控制接线；首字交付按真实 owner ACK 写既有 timing，回放不计 |
| 会话命令直接到 owner | 既有路由表 + trusted attach；发送/停止/排队/订阅路由测试和两 worker 部署 |
| Python 退出逐字中转 | 保留 replay producer 与业务桥；迁移定向用例和进程夹具；collection 验证 |
| 功能交付 | box 隔离 PG/Redis/runner/mock，三宿主、SDK/CLI、故障恢复；证据与未验证项见 acceptance.md |
