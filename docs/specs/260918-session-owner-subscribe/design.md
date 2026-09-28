# 会话订阅超时修复

关联 #2855；相关但不关闭 #2743、#1581。

## 现场与边界

prodapp，BA `v2610.0.0-beta.78`，2026-09-18 03:51–03:54 UTC：代理订阅与队列查询 30 秒超时，返回 `Session owner service unavailable`；owner 上同一订阅实际耗时 83–287 秒，同期 REST 仍成功。不是 owner 进程退出：容器 RestartCount 为 0。

03:52:26.727、27.016、27.092，同一个浏览器 sid `N4GmZHvT1pOyPe6mAAFR`、会话 `2026-0918-0333-6hg9dkpo` 三次建立上游连接。`_ensure_route` 在网络连接完成后才登记，正常页面并发的订阅与队列查询因此重复建连，覆盖后遗留未登记的连接。退出只清理最后一条，旧连接继续订阅和转发。替换失效连接时原来还会断开同 sid 的其他会话。

现场另有断开后继续回放，最终 `enter_room` 抛 KeyError 的堆栈。py-spy 原生栈采样命中 `server/bridge` 的同步 `json.dumps`、Socket.IO packet 编码；长回放计算占用 owner 事件循环。不能把另一个已知的投递确认超时 #2743 直接当作本次全部根因。

## 设计

1. 以 `(sid, session_id)` 为唯一连接所有权单位，第一次 await 前登记共享连接任务；并发请求 await 同一任务。一个调用者取消不取消其他调用者的共享连接；unsubscribe/disconnect 显式取消并回收连接中任务。
2. 已连接与连接中状态分别登记，任务完成即清理 pending，失败允许下一次重试。替换只关闭当前会话；清理失败或取消的握手也调用 disconnect，覆盖 Engine.IO 已连接、Socket.IO 尚未就绪的阶段。
3. 回放取得会话锁后、发送每帧前和入房间前检查连接。已断开的请求不再计算或发送剩余回放，单个与批量订阅入口均停止后续登记。
4. 将完整回放快照的分帧编码交给线程执行。仍持有原来的会话发送锁，保证回放与实时消息的顺序；不新增线程池、环境变量或超时，不丢弃事件，不改 REST 历史与 SDK 协议。

正常连接不增加全局锁；不同会话继续并行。存量进程中的孤儿连接需要随进程重启回收，代码合并不等于 prodapp 已恢复。

## 验收证据

- 同步屏障复现 3 个并发建连：旧实现 3 个连接，退出后遗留 2 个；新实现 1 个，退出后遗留 0 个。
- 回归覆盖连接中退出、连接失败后重试、替换不影响同浏览器其他会话、排队或回放中断开、回放分帧不在事件循环执行。
- 原有流式/回放顺序、只读查看脱敏、投递确认、单个及批量订阅测试继续执行。
- 本机 10 万条 token 事件分帧基准：前后均完整投递 100000 条；总耗时 99.2 / 99.1 ms，事件循环最长调度间隔 95.7 / 21.2 ms。此为合成基准，不代表线上端到端延迟。
- 上线验收须再统计同 sid/session 建连次数、订阅延迟及错误量；当前尚未上线，不能声明所有线上超时均已消失。

## 本期不做

不截断回放缓存、不重写投影、不新增协议/版本协商，不改变 SDK 或 daemon 行为；#2743 的投递确认指标及 #1581 的缓存容量独立跟踪。

本地验证：`pytest tests/test_socketio_session_route_proxy.py tests/test_server_bridge.py tests/test_projection_delta_throttle.py tests/test_server_socketio_handlers.py` 148 passed（process 用例单独运行）；`pytest tests/test_socketio_session_route_proxy.py -m process` 1 passed，涵盖 Go 历史端点与 TypeScript SDK 投影一致性。相关 Ruff 与 `git diff --check` 通过。
