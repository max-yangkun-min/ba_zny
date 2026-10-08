# #3402 功能验收

2026-10-08，基于 P2 `ab9cd111a`。性能与容量交 #3400，本文只记录功能与实际归约量。

| 场景 | 直接证据 | 结果 |
| --- | --- | --- |
| 普通追加 | `TestRunnerHistoryAppendProcessesOnlySuffix`：旧记录 10 / 1,000 / 10,000，均处理 2 条新增记录、1 个 turn；100 次 token 查询处理 0 条历史记录 | reducer 实例保持，追加量与旧历史长度无关 |
| message/tool/晚到注解 | `TestHistoryReducerOrdinaryAppendWorkIsConstant`：三档旧历史下，各处理 1 条记录、1 个 turn；已发布快照不被后续工具结果修改 | 只更新受影响 turn |
| 归约一致性 | 每批追加对比相同输入的全量 reducer；真实 box Go → TS AgentSession 最终 turns 与 REST 深度逐字段相等；Python SDK raw snapshots 同样对比 | 共用 REST reducer；数字编码与空列表保持原契约 |
| 缺增量、漏发布、子日志 | root fsync 无 XADD/后续 terminal 推送、增量缺帧、独立 child 写入、第二订阅者、trim、重连 | 低频修复收敛，完整答案权威 |
| 无父节点子日志的顺序改写 | 定向 Go 回归：child 文件不变后追加 root 节点，与带 Subagents 的 REST 完整快照比较 | 检测顺序变化并重建；该新增组合未重跑 box SDK |
| 旧字段更新与卡片 | AskUser 等待/回答、Context、Write 文件卡、child、timing；改写表包括 rewind/branch/compaction/原子替换/原地截断 | TS SDK = REST，旧 turn 移除 |
| 权限与慢者 | 真实 stalled polling 客户端被有界断开；owner/viewer、status、关闭 token；两个不同显示名用户跨两 Go 实例房间广播各一次，撤权后被移出且无后续广播；共享会话观看与撤权 | 补齐 P2 被 #3414 阻挡的不同名用户验收 |
| 真实消费者 | mock 模型 → 真实 runner → TS headless、Python SDK、Linux Go CLI；生产 Web、ChatView、扩展实际聊天组件 | mock 业务完成；三宿主显示改写后的答案，页面无 JS 异常 |
| 恢复与升级 | Redis 暂停后恢复、观看 Go 停顿/重连、在 12 秒 mock 模型请求途中重启观看 Go | runner 继续、最终历史唯一、没有副作用重发 |
| 回滚 | P2 Go `ab9cd111a` + 同期 Python/nginx/当前 Web/TS SDK、当前 Linux runner 的隔离 clone | headless mock 业务完成；本项无 DB/JSONL/Redis 迁移 |
| replay | `tests/test_replay_public_lifecycle.py` 的真实本地 Go/Python/SDK process 夹具；既有 Go replay 测试 | 既有游标/retract/独立回放生命周期通过 |

## 检查与制品

- Go：projections、server、runnerstream、socketiogateway 四包完整测试；定向 race 和四包 vet 通过。
- Python：`--run-process` 下 `test_runner_history_parity.py` 与 `test_replay_public_lifecycle.py` 共 9 个通过；本机未跑 Python 全量。
- Web：frozen install 与生产 build 通过。三宿主截图、请求清单及冷首页 → 技能切换外壳逐帧检查保存在外部验收目录。
- 运行材料：`~/artifacts/2026-10-08-3402-增量投影验收/`。box 独立 PG/Redis、两 Python worker、额外 Go 网关、mock 模型和 runner；主服务 8020 保留 main；清理后 PID/启动时间不变且 healthy，fixture 用户/组织、验收容器/网络及私密配置均已删除，锁已释放。仅 fixture session JSONL 改写；没有操作 prodapp、b52 或正式发布。

| 仍使用的来源 | 消费者 / 保留理由 |
| --- | --- |
| HistoryReducer / ProjectionBuilder.FromHistory | REST 与 Go runner 推送；全量与追加共用规则 |
| runnerstream 原始 JSONL + Redis | SDK、Web、扩展、headless、CLI；root/child 改写仍权威重建 |
| Python 业务桥 | 房间、队列、ASR、原生 daemon 等业务消费者；沿 P1/P2，未另建 runner 推送链 |
| 旧 Python runner log-read/log-project | P2 已删除；本项没有恢复路由或消费者 |
| Plugin Host | 复用 [#3311 真实联合验收](../261005-plugin-host/evidence/3311/README.md) 的在途配置更新、崩溃、Host 重启和 Host 停止后普通聊天证据；本项不改生命周期 |

## 组合限制与夹具修正

本轮没有重跑真实插件调用同时升级 P3 Go、完整旧正式镜像、ARM、多机共享文件系统、断公网容器、真实外部模型/ASR、原生扩展工具栏、所有历史旧 SDK 版本、长停机 Redis 全丢和容量压测。P1 的旧 server + 配套路由及两 SDK/CLI 回滚结果引用其既有验收；本轮新增的是 P3 → P2 回滚。未承诺未验证组合。

初次夹具失败保留在外部目录：复用旧 runner 出现 run-spec 405 后换本次编译的 runner；用户目录须放 `/users/<id>`；重启容器后重新建立 runner 网络；普通 mock 结果用 submit_result 工具，页面验证改用明确的纯文本历史夹具；回滚 clone 不能混入用于改写测试的未完成 run_start，改用独立空 workspace。最后结果以上表为准。

升级时 Go 内存缓存消失，客户端重新订阅并全量初始化；正在执行的 runner 不随观看断线停止。普通 Python 业务与插件调用仍遵守 P1/P2/Plugin Host 的有界排空约定，强停可能失败，平台不自动重放副作用。回滚不用迁移数据，需成套恢复对应 server/路由，不只改 nginx。
