# Socket 中转流内存与失败队列恢复（#3834）

## 现场与范围

preview-app 的 `blade:socket:out` 精确占用 15,871,106,404 bytes，约占 Redis 数据内存的 98.7%。三个会话各积压约 3,000 条 work-display 输入；已下线模型让 prepare 返回 422，重启后的 claimed 消息仍每 5 秒重试。每次错误恢复都更新队列并广播完整快照，10 万条快照最终挤满整机内存。

本次完整解决 #3834 的平台放大问题：限制中转缓存容量，并停止确定性失败的队列自动重试。不对相同文本去重，不删除业务队列，不替用户换模型，不改变任务接受、执行或历史语义。外部应用继续按分钟提交独立请求的业务策略不由平台改写。

## 不变量与实现

1. DB 队列和 JSONL 是权威数据。Socket 出站流只是短暂中转缓存，沿用 [既有断档恢复](../261008-go-socketio-gateway/design.md)：`prev` 链不连续时关闭传输，SDK 自动重连并重新获取状态；不重放副作用。
2. Go/Python 两个生产入口使用相同原子 Lua：最多保留 4,096 条记录，序列化记录预算为 64 MiB（每条另计 256 bytes），闲置 60 秒释放流及记账索引。字节边界允许保留一条跨边界记录，因此上界是预算加最大单条记录；不截断消息，也不新增消息大小拒绝。
3. 用一个有界 sorted set 保存 `stream ID -> 累计记录大小`，按累计偏移找到保留起点，再以 MINID 裁剪两个结构。无需遍历消息正文或每次执行 MEMORY USAGE；每条写入 O(log N)，回收总量摊销到已写入记录。Python 继续只发一次异步 Redis 请求，不加同步 IO、扫描或串行网络往返。两份 Lua 在回归测试中校验一致。
4. 流首次启用记账或索引已过期时，清空无法核算的旧中转记录；保留独立 tail，让落后的网关通过现有链校验恢复。闲置过期同样保留 tail。该恢复只淘汰广播缓存，不触碰 `runs:pending`、命令流、DB 或 JSONL。
5. prepare 明确返回不可重试的 4xx 时暂停队列；408/429 和 5xx 仍按原机制重试。首次准备失败可以将未发送的 claim 退回 pending；恢复中的不确定 claim 必须保留 execution ID，防止已送达的执行被重复创建。暂停后不再重试、改版本或广播；用户按现有入口修正设置并继续后，沿用原执行 ID。

## 覆盖面

- 写入：Go `Gateway.EmitRoom` 与 Python `BusinessSocket.append`，包括队列更新、房间控制、回执与保留业务事件。
- 消费：Go relay/prev 链、Web/扩展/嵌入 SDK 的既有传输重连及状态补查；runner 的直接事件推送、JSONL 历史不变。
- 队列：首次 dispatch、重启后 recovered claim、暂时失败重试、暂停、继续及终态结算。REST/Socket 的入队与继续仍使用同一 store。
- 不新增环境变量、数据库列或公共协议字段，不引入新业务状态机。

## 现场恢复与交付

先按 Redis 服务端时钟回收一分钟以前的旧中转广播，以释放 15 GB 缓存；不删任务。确定性错误队列可按现有暂停语义保留现场，避免继续广播。持续观察重启计数、内核 OOM、内存和首页接口，记录实际执行动作；不把本地测试或容器 healthy 当作现场验收。

代码通过 PR 交付；发布镜像与部署按用户指示执行。现场止血不能代替镜像修复，验收记录区分两者。

## 验证

回归覆盖：混合大小广播触发字节上限、条数上限、旧流接管、闲置过期后 tail 连续性、落后消费者能识别断档、Go/Python Lua 一致；首次/恢复中的 422 暂停并保留输入，恢复中保持执行身份，暂停后 revision 稳定，继续后只用原 ID，503/429 仍可重试。

### 已执行的验证

- Go `internal/socketiogateway`、`internal/server` 包测试通过；Python bridge 8 项测试与 Ruff 通过。
- 独立 Redis 7.4 容器验证 Python 实际 append 接线和 Lua。该容器在本机 arm64 Docker 上以 amd64 模拟运行，性能数据只作同机前后对照，不代表生产容量。
- 每种方案依次写入 500 条约 1 KiB 消息：写入 p95 从 0.175 ms 到 0.209 ms，事件循环延迟 p95 从 0.081 ms 到 0.090 ms。
- 160 条约 900 KB 快照：旧实现保留 160 条、占 146,882,628 bytes；新实现保留 75 条、占 68,853,552 bytes。写入 p95 从 2.482 ms 到 3.129 ms，事件循环延迟 p95 从 3.015 ms 到 3.204 ms。两者都没有正文遍历或同步 IO；新实现多出的 Redis 内部索引操作控制了持续写入的缓存占用。

## 现场恢复记录（2026-10-22，北京时间）

1. 用镜像内 `SessionMessageQueueStore.set_paused` 暂停三个确定性错误队列，保留全部输入和 claim；之后观察到队列又被恢复，故暂停不能作为唯一止血措施，触发恢复的调用方尚未查实。
2. 临时增加 4 GiB swap 帮助 Redis 越过旧 AOF 加载阶段；按 Redis TIME 裁剪一分钟前的中转记录，回收 100,006 条缓存，内存从约 14.95 GiB 降至 181 MiB。
3. BGREWRITEAOF 成功，base 从约 2.03 GB 压缩至 65,729,094 bytes；随后 swapoff 并删除临时文件，未写 fstab。
4. 公网偏好、Logo、历史、主题、模型列表全部 200，117–194 ms；本地 WebSocket 101、登录、带身份的 queue:list ACK 成功。
5. 保留临时运行时 timer `blade-redis-relay-recovery.timer`，每 30 秒只回收一分钟以前的 Socket 广播。它位于 `/run/systemd/transient`，不修改镜像或持久部署配置；现场缓存维持约 45–50 MB。10:07 至 10:12 未出现新 OOM，Redis RestartCount 保持 452，机器可用内存约 13 GiB。

该 timer 是旧版本的临时保护，**代码修复尚未部署**。修复镜像部署且确认缓存有界后执行 `sudo systemctl stop blade-redis-relay-recovery.timer blade-redis-relay-recovery.service`；不要在旧代码仍运行时提前移除保护。主机重启会丢失该运行时 timer，正式部署前须纳入运维交接。
