# Go 直接推送 runner 日志（#3408）

Closes #3408；Related to #3400、#3301。前置 #3401 / #3412 已合并。

## 用户收益与边界

用户继续通过一条 Socket.IO 看回答、停止和排队；断线后补齐保存的答案。Python 保留业务接纳、原生会话和辅助通知，退出 runner 日志轮询和逐字转发。普通追加仍用 REST 同源的全量投影，增量 reducer 留 #3402。

| 所有权 | 做法 |
| --- | --- |
| 会话命令 | Go 查现有 session_service_routes，直接交 owner；无路由沿固定 worker。连接身份由已完成 connect 的固定 worker 提供给 Go，Go 经受认证的内部 attach 传给 owner；凭据不进入 Stream、日志或客户端 |
| 辅助订阅 | owner Python 检查权限、登记 watcher/房间；控制回执启动 Go runner 订阅后才返回原 ACK。batch 在 Go 按单会话拆分后合并原 results |
| 读取 | 每实例每会话一个读取源；共享 JSONL 原料，owner/viewer/status 投影分域，每个订阅者保留自己的 log_seq/delta_seq |
| 唤醒 | 复用 runner:events 发布通知及现有会话 Stream；独立 Redis 连接接通知，通知丢失时每两秒修复有订阅的 root/子日志，包括运行中 |
| 首次与恢复 | 截 Stream 尾 T，读取 JSONL，重放保留的开放 step 临时增量到 T，再读 T 后数据。缺临时增量只撤叠层，持久答案决定末态 |
| 发送 | 每订阅者有界队列；发送批前复查当前 ACL，撤权停止，慢者断线并用原 SDK 补齐，不挡其他观看者 |
| 改写 | 原子替换、truncate、branch/compaction 与子日志变动触发既有 log:retract，SDK 重载 REST；log_seq 高水位继续保留 |
| 原生与 replay | 原生同名事件仍由 Python 桥发送；runner replay 临时叠层走会话 Stream，生命周期保持独立 |

## 升级与回滚

Go 停止先排空已接纳业务，关闭连接和共享读取源；SDK 重新认证订阅补齐，runner 不随观看者停止。Python 重启仍由 P1 连接恢复机制重新初始化业务/辅助登记，已启动的 Go 日志读取不依赖 Python 逐字 emit。在途副作用结果不确定时明确失败，不自动重放。

不改数据库、JSONL、runner Redis 格式、环境变量和版本握手。回滚使用旧镜像与配套路由；新镜像 Python 不提供公网 Socket.IO，单改 nginx 无效。Plugin Host 重启按期望清单恢复；插件升级先排空、停旧再起新，本项不改其数据与生命周期。

## 验收

定向 Go race/包测试、Python lint/类型和受影响用例；本机不跑 Python 全量。box 公共锁下隔离真实 PG/Redis/两 worker/Go/runner，用 mock 模型，保持 box:8020 main。对同一 JSONL 对照真实 SDK 最终投影与 REST，覆盖首次、晚加入、重连、漏发布、撤权、慢者、token/status、原生/辅助、三宿主与 Python SDK/CLI/headless。逐项证据与未验组合另记 acceptance.md。性能统一留 #3400，不做 preview/正式部署、tag/release。

发送任务退出的清理带具体订阅实例，由会话读者判断是否仍是当前订阅；状态订阅替换成完整聊天订阅时，旧任务不删除或断开新订阅。

活跃发送的首批立即发送，后续发送最多等待 100ms 聚合已排队且 replayed 一致的帧；没有新数据时不设定时轮询。每个发送包先查询最新 ACL，再按原顺序发送并保留全部 ACK 回调，既不按 token 查库，也不缓存授权结果。

队列单位统一为一次日志读取产生的有序帧批次，bootstrap 保留 token 也先合成一批，不因帧数超过 128 误判慢客户端；字节上限仍保留。初始读取后再确认订阅调用有效，之后才启动 sender；排队或读取期间取消的调用不留下发送任务。
