# 首字送达核验直接读取投影字段

关联：#3433，Related to #3400、#3301；基线为已合并的 `f851816ad`。

用户连续提问或重新打开会话时，历史补齐会经过首字送达核验。
该核验只使用三个时序字段，原实现却将整段 turn JSON 往返转换，连长正文与工具结果一起处理。
100 人诊断的 180 秒 CPU profile 中，`observeDurable` 占网关累计 11/178.72 CPU 秒；其中 Marshal 9.12 秒、Unmarshal 1.78 秒。它们是重叠调用路径。
干净版 200 人正式复测额外首字 P95 6.365 秒，订阅等待 P95 3.379 秒；本改动的容量收益还需合并后复测。

| 边界 | 实现与验收 |
| --- | --- |
| 唯一输入 | `RunnerLogReader.ReadCached` 已产生 P3 `projections.TurnProjection`；两个 turn:snapshot 生成位置均使用此类型 |
| 读取字段 | 直接读取 TurnID、StartedAt、FirstTokenMS；不读取正文、工具或 Context |
| 比较语义 | StartedAt 保持 string/null；FirstTokenMS 转为原 JSON 解码后的 float64/null；沿用原候选匹配规则 |
| 真正送达 | live owner 的真实 SDK ACK 与持久快照均匹配后，才沿用稳定写入 ID、writer 锁及有界后台写入保存 timing |
| 历史、回放、共享 | 沿用原持久投影；viewer/replay/reset 不产生送达测量；不改变事件或 REST 字段 |
| 消费链 | Go source →共享 Socket.IO→TS/Python SDK；内置 Web、扩展、嵌入式 SDK 继续消费同一字段 |
| 验证 | 现有 ACK 回归夹具改为生产类型，补充时间戳缺失时清除候选；定向 Go/race/vet、实际 SDK=REST及真实 ACK 写入 |

升级时进程内候选按原生命周期清除，P3 从持久日志恢复；在途写入继续按原锁和稳定 ID 收尾。
没有新表、字段或数据迁移，可换回旧镜像。Plugin Host 重启恢复、插件调用收尾及普通聊天沿用既有实现。

本 PR 不调整订阅预算、runner 并发或插件生命周期，不处理冷启动与所有订阅失败原因，不新增缓存、环境变量或版本校验。
单函数基准仅作耗时和分配对照，不能替代同快照、3 分钟预热与 20 分钟稳态的容量复测。
