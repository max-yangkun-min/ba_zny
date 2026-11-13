# SDK 临时压缩状态的历史对齐（#4321 / #4476）

## 问题与边界

压缩 start 是临时事件，终态可能没有送达。SDK 的历史窗口、临时 turn 和投影器 activeCompactions 缓存必须一起对齐；手动压缩另有 pending 请求，需要按原 run_id 对账。

本次直接修复 #4132 I2（后台输入继续处理）与 I4（实时、历史、恢复终态一致）。内置 Web、扩展、嵌入宿主和 PA 都消费共享 AgentSession；不在宿主复制压缩机制。I1 的可靠输入、I3 的工具与持久发布、I5 的归属机制不变。最初修复不改 PA guard；下文记录后续 main 对该 guard 的取代。

## 终态证据

PR #4476 的 P1 推翻了最初“replay start 不推进 revision，历史缺席就删除”的规则：自动压缩先发布 start，摘要生成结束后才写持久 compaction；收尾压缩甚至发生在 run_end 之后。真实进行中的压缩和“失败后终态发布丢失”都可能呈现为只有 start、历史缺席、业务 completed。run_end、会话 status、订阅 is_running 和墙钟时间都不能替代压缩终态证据。

最终规则：

- 同 ID 的持久终态优先于临时 streaming，迟到 start 不得回退终态；真实 end/error/abort（包括 log:notification）照常按 ID 收尾，保留批次顺序。
- 历史缺席时保留 streaming 压缩。所有新到达的临时 start（包括 replay）都推进 live revision。
- 历史整窗对齐后获取 fresh 会话详情。reconnect 在订阅 replay 处理后对齐；bootstrap 的缓存详情不能用于压缩清理，存在临时压缩时另取 fresh 详情。
- 只有详情明确返回 history_busy=false，才删除该次详情请求发出前已经存在的 streaming 压缩。占用、字段缺失、请求失败均保留；该请求发出之后新到达的 start（包括同 ID 的 replay）保留。过时 timeline 的详情不生效。
- 删除临时 turn 时同步重建投影缓存，不伪造成功摘要。手动 pending 仍只按原 run_id 的持久运行结果结算；无结果或查询失败不猜测完成。
- 保留 run_end 后 start 的同批/分帧与历史锚点失效回退用例。历史读取失败本身不是终态证据；重连仍获取 fresh 详情恢复业务状态，占用或未知时继续保留临时项。

不增加超时推断、永久压缩 ID 集合、版本校验、定时轮询或压缩状态机。

## 公开字段与 Go 探测

既有受会话授权约束的 GET /api/sessions/{session_id} 增加可选布尔字段 history_busy，表示当前会话历史写入方是否被占用；列表不增加此探测。历史目录不可读/不存在、没有配置 workspace 时省略字段，SDK 视为未知。

运行时只改 Go：详情在鉴权和元数据读取之后调用 sessions.HistoryBusy，内部 runnerControlState.busy 也复用该 helper。它调用现有 TryHistoryGuard，使用与 Writer 相同的 sidecar 锁，立即释放。OpenAPI 的 SessionQueryDetail 声明同步该字段，并经 scripts/update_python_routes_export.sh 生成到 Go 嵌入的 python_routes.json；公开 /openapi.json 由 Go 生成。构建期导出不增加运行时 Python 请求。SDK SessionDetail 与公共 API 报告同步；不增加端点、不暴露 internal 路由。

开销与竞争：

- 一次成功历史整窗对齐取一次 fresh 详情，在已有详情请求上增加固定的目录/锁文件打开、非阻塞加锁尝试和关闭；不扫描、修复或重写 session.jsonl，不增加数据库查询。重连不再并行重复取详情，ACK 的运行状态回退也复用重连对齐。
- Unix 使用 LOCK_EX|LOCK_NB，Windows 使用 LOCKFILE_FAIL_IMMEDIATELY。正在进行的写入持有锁时，探测立即返回 busy，不等待摘要生成，也不会释放或抢走 writer 的锁。
- 空闲时探测会短暂取得同一把锁并立即释放，可能与刚开始的新 writer 发生短暂竞争；不跨元数据读取、网络请求或响应编码持锁。文件系统调用仍有普通 I/O 开销，只涉及 Go 请求 goroutine，不占 Python event loop。
- 用真实 Writer 验证持锁时连续详情探测为 true、原 writer 仍能 append、释放后为 false、下一 writer 能立即打开；无法观测时字段缺失。

## 内置 Web 的 fresh 接线

内置 Web 的 fetchSessionDetailForHub 原来调用 QueryClient.fetchQuery，即使 staleTime=0 也可能复用 replay 之前的在途请求。因此 fresh 分支改为通过既有 BladeClient API 发起新详情请求并更新缓存；普通 bootstrap 继续复用短期缓存。fresh 请求捕获发出时的缓存身份，响应返回后身份变化则丢弃，禁止将旧账号数据回写新账号缓存。压缩判断仍全部位于 SDK，扩展、嵌入宿主与 PA 默认直接消费同一个 SDK。

## 验证与限制

新增 Go 详情用例在旧实现上因缺少 history_busy 失败；SDK 新回归 4 项失败、1 项既有保护通过；内置 Web 的在途请求回归也先失败。修复后覆盖：重连且仍占用/字段缺失时保留压缩和 PA guard，明确未占用且丢终态时清理，同批终态正常收尾，观测请求之后的新 start 保留，以及同 ID 持久终态、两个压缩 ID、刷新失败恢复、投影缓存同步与手动 pending。

本地验证（macOS arm64，Go /opt/homebrew/bin/go 1.26.4，测试并发 2）：

- web/pnpm install；agent-client gen:types:check；web/api:check；agent-client biome lint 通过（保留 HEAD 原有的一处未使用参数警告）。
- agent-client 五组定向：367 通过；标准全量：790 通过、2 原有跳过。
- agent-react 全量：1000 通过、21 原有跳过；PA 全量：515 通过；web/pnpm typecheck（含 SDK、agent-react、Web、扩展、PA）通过。
- Go server 与 host/sessions 的 vet 通过。host/sessions 全包通过；server 全包只有 TestRootPreviewOccupiedPortAndUnauthenticatedAccess 失败，已在未修改 HEAD 归档同样复现，属于既有 #4334；显式排除该项后的 server 与 host/sessions 回归单独记录，不把全包失败称为通过。
- Go OpenAPI 字段回归及嵌入生成物检查通过；Python 声明与原始 /openapi.json 关闭回归 2 项通过；内置 Web 缓存回归 13 项通过。

PA 用例使用真实 SDK 与 SQLite、受控 BA 传输，只证明 guard 保留、恢复后后台提交发送一次；不冒充 runner 消费或 PA 持久发布。未执行真实部署/现场复核、真实存储→runner→工具→PA 时间线整体验收、SDK 标准 test 脚本排除的 Python artifact context-parity 专项，以及项目原有跳过项。

同步 main f4077192c 后补齐 Go 的 OpenAPI 嵌入生成物，并在原推送设置测试夹具中显式启用开发者模式（产品默认仍关闭）；重新执行上述全量验证。fresh 请求的身份回写 P1（4551551179）同样先红后绿。


## 同步 main 5e10111c4（2026-11-13）

本节取代上文关于当前 PA guard 的描述；先前验证数字保留为当时记录。

- #4491 把经济空闲整理交给 BA，以同一个 run_id 持久投影 start 与终态，SDK builder 也已记录 compaction turn，阻止同批迟到 start 覆盖终态。复用 main 的实现，不再由本 PR 重复增加 turnsById 写入。
- #4474 把 PA 改为薄发件箱，各类输入在压缩期间也交 BA 可靠准入，PA 不再依赖 activeCompaction/compactionPending 阻挡后台输入。冲突测试以 main 的新语义为准，删除本分支依赖旧 guard 的真实 SDK/SQLite 夹具，不恢复 PA 的空闲整理调度或等待逻辑。#4482 的准备/持久化性能改动原样保留。
- 三个 SDK 根因仍未完全消失：builder 的同 ID 终态防回退已有 main 覆盖，但 history-page 合并仍可能让重放 streaming 覆盖历史终态；_seedTurns 仍未清 activeCompactions；手动 pending 在原 run_id 终态不再出现在增量重放时仍需持久结果对账。因此保留历史同 ID 终态优先、缓存同步清理和原 run_id 对账。
- history_busy 仍必要。#4491 的持久维护终态仅覆盖经济整理。普通策略 finishAndCompact 仍先 AppendEnd 再 finishCompaction；compaction.run 的失败持久化仅限 manual 或经济维护路径，普通自动压缩仍可能只有临时 start/error/abort。终态丢失后，历史缺席与业务 completed 不能证明它已结束。保留既有授权详情的可选字段及 Go 非阻塞探测，不扩展协议或引入时间猜测。
- agent-session 冲突采用 main 的 readOnce/refreshGeneration 合并终态重放读取及 lifetimeAbort 取消结构，在每次有效历史应用之后完成 fresh 详情与手动请求对账；历史锚点失效重试同时保留 revision 边界和 refreshGeneration。经济整理的持久 start、summary、failed/interrupted/skipped 和状态订阅终态用例，与原缓存清理用例一起保留。

触达 #4132 I4 的共享 SDK 实时/历史/恢复路径；I2 的 PA 输入准入采用 main 的 BA 所有权。Web、扩展和嵌入宿主仍消费同一 AgentSession，没有新增宿主判断；本次不改 I1/I3/I5 的消费、发布和归属实现。


## 本次合并后的验证

macOS arm64，Go `/opt/homebrew/bin/go` 1.26.4，Vitest/PA 测试并发 2：

- `cd web && pnpm install` 通过。
- `pnpm --filter @blade-hq/agent-client test --maxWorkers=2`：731 通过、3 跳过。五组 `agent-session/compaction-history/chat-consistency/dual-channel/state` 定向 Vitest：350 通过。
- `pnpm --filter @blade-hq/agent-react test --maxWorkers=2`：复跑 1000 通过、21 跳过。首轮重置恢复测试超时并引起后续用例失败，失败文件单独复跑 7 项通过，随后全量通过；未修改测试超时或产品逻辑。
- `cd apps/personal-agent && pnpm exec tsx --test --test-concurrency=2 tests/*.test.ts`：复跑 501 通过。首轮 Mod 演示用例出现 worker interrupted，完整复跑未复现；未修改该模块。
- `cd web && pnpm typecheck`（全部 workspace，含 SDK、agent-react、Web、扩展、PA）、`pnpm api:check`、`pnpm --filter @blade-hq/agent-client gen:types:check` 通过。相关 biome lint 无错误，保留 main 的 replay-public-process.test.ts 未使用 payload 参数警告。
- `bash scripts/update_python_routes_export.sh --check` 通过；Python 详情可选字段/旧 OpenAPI 关闭回归 2 项通过；Web session-cache 定向 13 项通过。
- `cd ba && PATH=/opt/homebrew/bin:$PATH /opt/homebrew/bin/go test ./internal/server ./internal/host/sessions ./internal/host/projections`：host 两包通过，server 仅既有 #4334 端口隔离测试失败。相同三包 `go vet` 通过；详情字段与 OpenAPI 定向 Go 回归通过。
- 额外执行 `go test ./internal/runner/compaction ./internal/runner/loop`：compaction 全包通过；loop 仅 `TestModelHistoryMatchesPython` 失败（3 个子项，模型时间/图片投影与旧夹具预期不一致）。将 `origin/main` 的 ba/daemonrpc 独立归档，使用 `GOWORK=off` 在未修改源码上重跑该项与 #4334，两个失败均同样复现。当前 PR 不修改这些无关基线，不宣称 Go 全量全绿。

未验证：真实部署/现场复核、真实存储→runner→工具→PA 时间线整体验收、SDK 脚本排除的 context-parity-artifact 专项，以及原有环境/性能跳过项。PA 全量证明新的 BA 准入夹具语义，不等价于真实 runner 消费或持久发布。
