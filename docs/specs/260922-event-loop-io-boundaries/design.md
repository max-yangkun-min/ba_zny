# 控制消息、看板轮询与镜像读取的事件循环隔离

Issue：#2927、#2929。Related to #2922、#2424。
基线：`fe16d4886`，已包含 #2911、#2923。

## 目标与边界

慢数据库事务或 Docker 请求不应阻塞同一个 Python worker 的其他请求、心跳和推送。
本期覆盖 daemon WebSocket 连接/控制消息、看板任务列表/详情 GET，以及沙盒创建/复用
时的镜像扫描与 digest 读取。每个同步工作单元完整离开事件循环，不拆开 Session 生命周期。

## 设计

- daemon handler：verify_key、upsert_instance、touch_heartbeat、sync_agent_runtimes
  鉴权通过 asyncio.to_thread，三类写入使用单线程专用执行器，并逐次 await；鉴权完成后才登记连接，registry/WebSocket 仍只在
  事件循环操作。同一连接的消息仍串行处理，心跳频率和持久化时机不变。各 store 方法自己
  创建/关闭 Session，事务锁及提交/回滚都在同一个线程，保留现有线程锁。
  同一 machine_id 的鉴权、upsert 和连接登记共用一把异步握手锁，防止旧连接的慢查询
  晚于新连接返回后覆盖新连接；不同设备独立执行。锁仅用于握手，通过弱引用自动回收，
  不持有到消息循环，也不把它作为跨 worker 协调机制。
- 看板任务列表/详情：函数体没有异步操作，改为 FastAPI 同步 def 路由，成员校验、查询、
  隐式归档、payload 中的用户/会话查询与历史投影一起在线程执行。不改字段、归档规则、
  错误状态或权限。历史事件写入继续使用既有唯一键 upsert；缓存只是减少重复解析。
- Docker：创建路径的 resolve_newest_local_sandbox_image 和新建/复用路径的
  _cache_image_digest 使用已有 Docker 专用线程池。await 完成后才继续生命周期，保留
  digest 读取失败时的空值语义，不增缓存、不调整镜像选择或线程池容量。
- 取消语义沿用已有线程派发：已执行的同步事务/请求不能被线程取消；它们自行完成资源
  清理。没有新建后台写队列、重试或 Session 共享。不得把 registry/socket 操作搬入线程。

### 为什么看板接口改为同步 `def`

收益是让慢数据库调用不再占住整个 worker 的事件循环，并不保证这一个接口自身变快。
FastAPI 会把普通 `def` 路由派发到工作线程执行；`async def` 路由则在事件循环执行，
其中直接调用的同步函数不会自动进入线程池。声明了 `async` 不等于内部 SQL/COMMIT 变成异步。

| 路由写法 | 同步数据库调用执行位置 | 数据库等待 100ms 时的影响 |
|---|---|---|
| `async def` 中直接同步查库/提交 | 事件循环线程 | 同一循环上的其他请求、心跳和推送也无法调度 |
| FastAPI `def` 路由 | 工作线程 | 当前请求仍需等待，但事件循环可以继续调度其他任务 |

这两个看板接口的函数体没有需要 `await` 的操作，而是完整的同步工作链：成员权限检查、
查询、隐式归档提交和 payload 构建。整条链交给 FastAPI 派发，可避免只包住表面查询，
却漏掉 commit 或 payload 内部同步 IO；Session 的创建、使用与关闭仍在同一线程内完成。

代价是线程派发开销；线程池并发容量有限，饱和后请求仍会排队。这不会减少 SQL 数量、
加速数据库或消除 Python CPU 计算的 GIL 竞争。若接口主要使用可 `await` 的异步 IO，
应保留 `async def`；很短的纯内存逻辑也不应仅因没有 `await` 就一律改成 `def`。
本次选择依据是实际存在的同步阻塞调用，而不只是函数里有没有 `await`。

执行机制见 [FastAPI 官方并发文档](https://fastapi.tiangolo.com/async/#path-operation-functions)。

## daemon 写入的线程池隔离（#2929）

upsert、heartbeat、inventory 都会争用 DaemonStore._lock。统一通过单线程专用
执行器派发完整事务，等待的写入留在执行器队列，不占默认线程池；鉴权读取不取这把
写锁，继续使用默认线程池。同一 inventory 的 REST 刷新入口也复用这一派发方法，
其权限查询移出事件循环。同步管理接口继续沿用原有 store 锁，跨进程隔离仍由数据库承担。

不增加写并发、不改变提交频率、不加环境变量；专用线程按需创建，由 Python 执行器
退出机制回收。保留 contextvars。所有调用均 await 写入结果，不做后台写入确认。
已开始的事务取消后仍完成并释放资源，专用线程不会因此提前开始下一次写入；尚未执行
的任务可取消。这比“asyncio.Lock 包住 to_thread”更直接地保持取消期间的并发上限。
写事务本身仍会排队；此处保证其不会占满默认 executor，并不承诺数据库吞吐提升。

## 对 #2923 的复核

#2923 修复了会话归属查询的 HTTP/Socket.IO 入口，命中缓存不派发线程，未命中由完整
同步方法在线程执行；缓存本身已有 threading.Lock。文件扫描主体也已移出 loop。
但其 AST 检查只识别直接调用的 8 个目录操作名称，不识别间接同步 store、日志 flush、
Path.stat/resolve、属性触发 Docker 请求，因此扫描通过不代表所有同步 IO 已清零。

仍未覆盖：

- 本期的 daemon 控制消息、看板 GET、镜像读取。
- 原生聊天 `(await to_thread(history_store, ...)).append(...)` 只隔离了取 store，
  append 仍在 loop；属 #2168 的历史追加范围。
- 搜索索引校验、任务恢复、daemon 资产同步还有同步查库；#2923 已明确列为非目标。
- 文件扫描前的路径解析及 daemon 文件内容 base64 编码等也仍在 loop，需按实际规模量化。

## 对 #2424 的复核

#2424 是 2026-09-07 单 worker 时代的多条故障链总追踪；09-21 已是多 worker。
不能继续把旧的单 worker 配置当作现状，也不能用本次局部修复关闭整体问题。
它还跟踪 WebSocket 压缩（#2436）、跨 worker 序列化/路由（#2687、#2858）、历史缓存
（#2120）、宿主 IO 预算与多用户公平性、部署后的生产 SLO。这些不因 IO 派发而消失。
子 issue 关闭只表示其当期代码交付，生产复验/部署证据仍按主 issue 的移交表跟踪。

## 验证

- 回归测试以线程边界和有界事件协调验证真实故障，不靠长 sleep；daemon handler 覆盖
  登记、心跳、inventory、断开，ASGI 覆盖列表/详情的整个同步读取和 payload。
- 复用现有归档、任务输出、项目成员、daemon store 与 Docker provider 测试，确认语义。
- Docker 派发登记进既有池归属测试，覆盖镜像 list 与 image 属性触发的 inspect。
- 本地慢依赖对照实验记录修改前后 loop lag；区分注入延迟实验和生产压测，不将累计采样
  解释成单次时延。生产 PG/WAL 与真实 Docker 重压的整体 SLO 复验需后续部署验证。

## 本 PR 不做什么

不关闭 pre_ping、不更换 ORM、不新增配置；不改鉴权协议、schema、心跳频率、归档规则；
不调整日志输出、PG/WAL、宿主预算、WebSocket 压缩和跨 worker 路由；不宣称消除全部
事件循环阻塞或完成 #2424。Closes #2927、#2929，其他事项使用 Related to。

## 本地验证结果（2026-09-22）

相关回归第一组：151 passed、5 skipped（既有临时沙盒路径跳过）；包含真实 SQLite
事务的 daemon handler、真实 ASGI 的任务列表/详情、原有归档/成员权限/任务输出与
Docker 创建/复用测试。daemon 测试在 heartbeat commit 中等待有界 threading.Event，
由主循环释放；若提交仍在主线程便无法满足测试。数据库查询与提交均记录工作线程。

对照实验以 `fe16d4886` 的原始 handler 为 before，本分支为 after，使用同机临时
SQLite、SQLAlchemy commit 事件中注入 80ms 同步延迟，1ms ticker 记录相邻调度间隔。
每种场景各做 5 轮，看板每轮连续 5 个列表请求；daemon 每轮登记、5 个 pong、一次
inventory，共 7 次提交。逐轮提交次数保持不变。

| 场景 | before 最大 tick 间隔中位数 | after 中位数 | after 各轮范围 |
|---|---:|---:|---:|
| 看板列表 | 435.55ms | 2.49ms | 2.04–14.77ms（含首次线程池启动） |
| daemon 控制消息 | 597.79ms | 2.04ms | 1.85–3.74ms |

before 提交均为 MainThread，after 分别为 AnyIO worker thread / asyncio executor。
这是慢依赖隔离实验，不是 PostgreSQL 性能基准；实际 SQL/WAL 耗时、生产吞吐和真实
Docker 重压尚未部署复验。原始脚本和逐轮结果保存在本机
`~/artifacts/loop-blocking-20260922/benchmark.py`、`benchmark-results.json`。

## Review 补充验证

同设备重连回归用有界事件卡住旧连接的鉴权查询，确认新连接不会抢先登记，另一台设备
仍能完成握手；旧连接退出后，当前连接仍是新连接。握手结束后锁可自动回收。


## 默认线程池饱和回归与对照（#2929）

35 个 daemon store/registry/lifecycle 相关测试通过。新增真实 SQLite 回归使用只有
2 个工作线程的默认 executor，6 路心跳/inventory 加 REST inventory 刷新并发，
用有界事件卡住首次 COMMIT：无关默认线程任务与真实鉴权查询必须在释放提交前完成，
只有 1 个写方法进入工作线程。另覆盖正在运行的 handler 被取消时，后台事务仍串行
完成、后续 7 次写入最终全部落库，以及 contextvars 保留和登记写入的专用池归属。

同机 5 轮对照：6 路真实 SQLite 写入，首个 COMMIT 注入 200ms 延迟，默认池 2 线程。
before 是修改前 asyncio.to_thread，after 是单线程专用池，提交数均为 6。

| 指标（5 轮中位数） | before | after |
|---|---:|---:|
| 无关默认线程任务耗时 | 211.012ms | 0.639ms |
| 鉴权查询耗时 | 211.197ms | 0.759ms |
| 写方法占用工作线程峰值 | 2 个默认池线程 | 1 个专用线程，0 个默认池线程 |
| 写任务最长派发排队 | 209.088ms | 210.458ms |

写入自身仍排队，收益是隔离默认线程池，不是提升数据库吞吐。这是注入延迟实验，
不是生产性能保证。脚本与逐轮结果：
`~/artifacts/loop-blocking-20260922/daemon-executor-benchmark.py`、`daemon-executor-results.json`。
