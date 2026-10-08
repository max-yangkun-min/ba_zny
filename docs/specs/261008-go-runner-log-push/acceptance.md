# 功能验收记录

基线 main `89c30c953`（#3412），2026-10-08。性能留 #3400。

box 公共锁下使用独立 PG/Redis、两 Python worker、真实 runner、mock HTTP 模型及 Go 网关；公网隔离端口 33408，额外网关 33409/33410。正式 main 的 8020 未重启。单 worker clone 用于原生 daemon 协议夹具；旧 server 源码/二进制与配套 nginx clone 用于回滚，不代表正式镜像发布验收。

| 验收 | 证据与结果 |
| --- | --- |
| 首订阅 / 晚加入开放 step | 同一 JSONL 与保留 Redis delta 经真实 Go → 两个独立 AgentSession；都恢复临时答案 |
| 缺临时帧 | 跳过 delta_seq，撤临时叠层，不拼接缺帧答案 |
| fsync 成功但没有 XADD / terminal 发布 | 只追加 JSONL、无后续发布；两秒修复补齐完整答案与末态；两个 SDK state.turns 与 REST turns deepEqual，全字段 |
| 重连、trim、子日志单独变化 | SDK 重新认证按游标恢复；删空 Stream 后稳定；只写 child JSONL 后主动补齐；最终全字段 deepEqual |
| Python SDK | 真实 subscribe 收集 turn:snapshot，与同会话 REST turns 全字段相等；真实 run、polling/WebSocket、无效 bearer 拒绝 |
| CLI / headless | 当前源码 amd64 CLI mock run 返回 completed/完整答案，internal_stream_tokens:false；TS headless 返回完整答案 |
| owner/viewer / status / token 关闭 | 两账号共享 live/history，查看者写入拒绝、撤权后 REST 403；status 只发控制事件；关闭 token 保留持久快照 |
| 慢客户端 | 真实 Engine.IO polling 连接停止 GET，五秒写等待后断开；Go race 用例验证独立队列/撤权不挡其他订阅 |
| 直接 owner 路由 | 查 Redis 确认固定 worker 18022，owner 18020；subscribe/send/queue:list/append/stop/unsubscribe 均成功，Python route 日志只有 owner local；Go 定向测试核验同 sid/trusted 身份、attach 一次与命令路径 |
| Go 在途重启 / Python worker / 租约失效 | 真实 mock 对话中重启额外 Go，runner 继续，SDK 重连后答案唯一；worker 重启及租约过期均重连，后续 live 可用，无副作用重放 |
| 辅助业务 | GIS 去重/历史、batch status、手动 compact 接纳、board-task 广播、真实文件 watcher 通过 |
| 原生 | 单 worker 隔离 clone，真实 daemon + Codex JSON-RPC CLI 协议夹具，live/history 有相同答案；两 worker 原生调用最初报 daemon 离线，未声称通过 |
| 三宿主 | 生产 dist 的真实 Web 读取答案；真实 ChatView、ExtensionChat 组件页面发送 mock 对话并结束；组件夹具不等于发布浏览器扩展 |
| 回滚 | 旧 server + 配套 nginx 隔离 clone，当前 TS SDK/headless 再次 mock run 返回完整答案 |

补充同源 JSONL 夹具覆盖 AskUserQuestion paused、ask_user_answer 续跑、Context sources、Write 工具结果。两SDK真实回放停止/续跑由进程测试覆盖。历史回溯追加 marker 曾在真实对照中留下旧 turn，已改为触发既有 retract/reload并增加 Go 回归测试，修复后真实对照通过，SDK 最终 turn 与 REST 全字段相等。

| 本机检查 | 结果 |
| --- | --- |
| Go 三包 test / 定向 race / vet | runnerstream、socketiogateway、server 通过 |
| Python 定向 | 108 个订阅/业务/投影 + 7 个 bridge 通过；28 个 replay/skill process + 2 个 compaction/progress process + 2 个历史/Context 跨语言对照 process 通过 |
| Ruff / Pyright | 通过，无新增同步 IO 热路径；Python 不再读/投影/emit runner token，只做订阅控制与业务接纳 |
| collection / duration baseline | 7303 tests，六分片与一个串行用例并集一致；compact --check 通过；未本机执行 Python 全量 |
| 前端生产构建 | pnpm 10.33.0 frozen install + build 通过；未修改 SDK/宿主代码、动态 import 或分包 |

未验证：真实 LLM、ARM、断网整包部署、preview/正式镜像发布与正式扩展包；真实 Plugin Host 在途升级/崩溃（本项不改插件）；长时间 Redis 全丢、多机、容量与性能；三宿主每一种故障组合、native 两 worker；房间多人邀请遇到已有 PG 同名约束，另跟踪 #3414，因此未完成该轮房间广播/撤权实测。P1 的其他组合不在本项重复声称实测。

隔离 fixture 两账号同名触发已有 `uq_chat_room_member_active_name`，409 文案误报已在房间；该失败与本 PR 的 runner 推送无关，保留失败记录。最初复用的旧 CLI 二进制超时，重新编译当前源码后通过。文件 bind mount 的 inode 不随 host rename 更新，因此最终 Go 验收使用容器内明确的新二进制路径。

线上 review 收尾：旧 sender 清理限定到具体订阅实例；活跃发送合并排队帧，100 帧共用一次新 ACL 查询的定向 race 测试通过。首批立即推送，后续包最多等 100ms；没有数据时不空轮询。CI 认证容量测试波动另记 #3416，同一提交重跑已通过。

第三轮 review 收尾：队列统一按读取批次入队，300 保留帧晚加入/缺帧/漏终态发布定向 race 通过；取消初始读取后无 sender，下一次订阅正常发送。
