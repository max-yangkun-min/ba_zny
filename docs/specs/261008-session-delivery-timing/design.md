# 同连接多会话首 token 送达测量

Closes #3417，Related to #3400、#3301。

| 场景 | 行为 |
| --- | --- |
| 同一连接的两个会话交错输出 | 各留最多一个未完成的诊断 ACK，第二个会话独立确认 |
| 同一会话仍未回 ACK | 后续答案继续发送，不增加回调；原 ACK 30 秒超时后释放槽 |
| ACK 返回 | 仅释放对应会话的槽；重新确认 owner 权限后记录真实耗时 |
| viewer、历史补齐与 replay | 沿用 runnerstream 的 live owner observer 条件，不产生实时测量 |

连接内以 sync.Map 按 session ID 占槽，Socket.IO 原有超时负责清理回调；不新增通用 ACK 框架、协议、环境变量或后台扫描。失败发送也释放槽。诊断 ACK 不参与答案发送等待。回调上限随该连接在 30 秒内发送测量的不同会话数变化，每个会话最多一个；不承诺恶意无限会话输入的全连接固定上限。

升级 Go 网关时连接断开，未完成的诊断测量丢弃，SDK 沿用现有重连和历史恢复。已写入的 turn_timing 仍沿既有历史投影供流式与历史读取。没有数据库变更，回滚镜像仍可读现有历史。Plugin Host 重启、插件进程交替与在途插件调用保持既有机制，本次不改这些路径。

验收使用动态端口的真实 Socket.IO WebSocket 帧：延迟 s1 ACK，先确认 s2，检查独立回调；交错继续发送 200 包，实际 Socket.IO 回调表仍只有两个条目；完成 ACK 后可测下一轮。runnerstream 定向测试覆盖 bootstrap replay、live viewer、live owner；已有 server timing 测试验证真实 ACK 与 durable snapshot 都到达才写一次耗时。只做功能验收，统一容量与耗时收益留 #3400；不部署 box，不修改 SDK，不补历史缺失测量。
