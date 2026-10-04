# async 路由同步 IO 修复（#3268）

## 边界与设计

这是 #3262 I6 允许的热路径性能修复。响应字段、鉴权顺序、流式/历史投影和
运行环境选择保持原有契约；不迁移路由，不重构 SessionManager，不引入统一执行器。

- 没有 await 的阻塞路由改为 `def`，使用 FastAPI 的线程池。浏览器 status
  例外：manager 只允许 loop 线程访问，保留 async，仅将会话鉴权查库送到 worker。
- 有 await 的路由将同步查库、整文件读写放进 `asyncio.to_thread`。
  连续查询及依赖其结果的验证尽量在同一个局部同步闭包中执行；遇到运行时 RPC、
  Socket 广播或其他 async 操作才分阶段。store 在 worker 内自己打开、关闭 DB session，
  不在线程间传递活跃 SQLAlchemy session。
- 看板与房间接口先验证访问权限，再做原有副作用。房间消息和成员广播留在 loop。
- 本地创建项目的 create、上传、zip 解压和失败补偿由同一 worker 拥有。
  取消 waiter 不会停止 worker，因此用 shield 等写入完成，再删除项目及新建目录；
  不删除用户选择的既有目录。bootstrap 失败/取消也走项目清理。
- 从会话创建项目、将会话加入项目的连续写入与补偿在同一 worker 中执行。
  不新增事务、锁或跨实例状态；保留原有补偿与错误码。
- 看板任务 create/update 的写入用 shield 等待完成，即使取消也先在原 loop 调度
  已持久化的 queued run，避免写入已成功但派发被跳过。复用已有请求取消收尾模式。
- 同一原则用于 sandbox 创建后的绑定与父子元数据登记，以及手动任务启动的
  会话关联、接手事件和任务指针更新：连续同步操作收进 worker，shield 完成后再广播。

守卫保留原来覆盖整个 server 的目录遍历/整树删除扫描。新规则仅检查带 router
装饰器的 async 路由：整文件 IO、会话访问 helper、store/index/user DB 方法，以及
通过不动点找到的同模块同步 helper。识别链式 getter、本地赋值和 Depends 参数。
跳过嵌套 def/lambda 和线程调度参数，不扫描跨模块 helper 或 engine.session_manager。
原扫描器自测由前置 #3263 删除，新规则不增加扫描器自测或白名单。

新增规则找到的同类阻塞也纳入修复，包括 API key / daemon 的 Depends store，以及
同模块的 checksum / 配置 / Solution 文件 helper，避免为了维持原始数量留下命中。
上传 helper 是创建项目已经调用的真实整文件读写，调整为 worker 内读写，保留原有
async 入口供现有调用方使用。

## 不变量与非目标

I1：不修改事件或投影。I2：不加环境变量、版本校验。I3：不改测试分片、CI job、
collection 或耗时基线校验。I4：不增加启动期共享资源准备。I5：不增加 Go→Python
调用。I6：只有现有 IO 的执行线程变更。I7：独立 PR，硬前置 #3263 合并后才合并。

本 PR 不做跨模块 IO 守卫、访问权限统一、Python 架构投资、Go 迁移、连接池调参，
也不把沙盒能力复制到 daemon。

## 性能与功能证据

性能实验在同进程 ASGI 请求旁运行 5 ms heartbeat，将代表 store 操作替换为
100 ms 同步慢操作；before 函数取自 `900fa70df`，after 使用本 PR。无真实网络、
固定端口或全量 Python 回归。请求自身仍需等待 IO，衡量的是 loop 可用性。

| 接口 | before 最大 heartbeat 间隔 | after 最大间隔 | heartbeat 次数 before / after |
|---|---:|---:|---:|
| agent_board.list_projects | 107.6 ms | 8.6 ms | 4 / 23 |
| sessions.rewind | 115.8 ms | 6.6 ms | 4 / 23 |
| chat_rooms.add_agent_member | 116.9 ms | 7.0 ms | 4 / 22 |

真实文件 SQLite 的看板列表：64 并发 × 3 轮，192 次响应均为 200 且各返回 10 项，
298 ms，零锁错误。实际 SQLite QueuePool size=5、max_overflow=10，WAL、
busy_timeout=5000 ms、check_same_thread=False；PG 原配置 size=5、overflow=5。
不改变池配置，单方法关闭 session 后才进入下一步。

取消回归用线程 Event 控制写入：worker 开始后取消路由任务，释放 worker 让其继续
写文件，最终断言项目行与新建项目目录均无残留。沿用现有创建失败/zip 路径保护、
403/404、房间、会话和 SDK 路由测试验证响应契约。
任务创建/重新分配两种取消回归使用真实文件 DB 和 Event 控制写入，断言 queued run
存在且调度仍在原 loop 执行；浏览器/任务/守卫 review 回归覆盖这两条修复。
另用临时 Event 实验取消 sandbox bind 和任务 add_session：元数据、任务指针及
后续广播均完成（2 项通过，脚本仅留本机证据目录），相关路由 144 项通过。

画面健康检查复用已 offload 的 base/headers，token 自愈后的重新查找也离开 loop。
群文件删除与展示状态清理收拢为同一个 worker，shield 收尾后广播；临时取消实验
断言清理及广播完成，1 项通过；画面/群聊/守卫相关 108 项通过。

daemon 密钥轮换/撤销等待 worker 完成后断开旧连接，避免取消 waiter 后旧鉴权连接继续有效。
两种真实 SQLite 取消回归及相关 daemon/守卫共 14 项通过，断开操作仍在 loop。

实验脚本保存在本机 `~/artifacts/3268-evidence/`，不纳入产品或 CI。

## 未验证组合

未启动真实 PG、多 worker 或真实 daemon；未压测 SQLite 并发写入、池耗尽和长事务。
未模拟进程被 SIGKILL、存储失联导致补偿失败或重复取消。
bootstrap 的真实远程资源创建与客户端断线组合未做端到端验证。
扫描按 issue 边界不保证跨模块 helper / SessionManager 的所有同步 IO 均已离开 loop。
