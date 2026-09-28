# Sentry 活跃分组分诊与断连生命周期修复

## 范围与证据

父项 #2880；基线 `73c373f4b`。事件证据来自 issue 在 2026-09-18 的离线快照，代码结论来自本次 main 核对。快照声称 42 组，但正文仅提供 **18 个不同 shortId**；另外 24 组的 ID、事件与性能明细未提供。本文不是完整 42 组清单，也不是生产修复证明。

本期 PR 包含 #2883（镜像转发任务回收）和 #2884（转发 ACK 超时）；其余独立根因建立原生子 issue 或复用已有跟踪。父 issue 保持开放。未访问或 resolve Sentry，未发布、部署；不能以已关闭历史 issue 或本地回归通过为生产关闭依据。

## 分诊表

“候选”表示事件还不足以确认根因。责任栏是后续领域归属，具体认领由关联 issue 管理。

| 分组 | 归类与当前判断 | 权威跟踪 / 责任与下一步 |
| --- | --- | --- |
| 2T | 可恢复空历史噪声；当前 repair 仅在 last resort 后仍不合法才 error，和快照旧文案不同 | #1942 / #2440 已有实现；父项负责核对事件实际 release/来源和部署后窗口，不能重做过滤 |
| 5Y | 产品缺陷：浏览器 ACK 超时由 AsyncClient 后台 handler 泄漏 | #2884，本期修复；server transport |
| 67 | 断连竞争；#2856 已在 replay 的异步准备后及入房前检查 SID | 父项跟踪 #2856 上线复核；server transport；若新版本复现需精确抛出点 |
| 66 | 产品可用性问题，未符号化前不能和 5Y 认定同根因 | 复用 #2050；web/SDK，恢复 beta.78 sourcemap 后定位具体调用 |
| 34 | 正常断连泄漏为未处理异常 | #2883，本期修复；server transport |
| 3A | 产品缺陷：定时记忆复盘未限制输入预算 | #2885；memory，和 6K 同入口合并 |
| 5X | 产品缺陷候选：HTTP 请求断连或 middleware 未响应 | #2886；server HTTP，先复现 ASGI 取消链 |
| 41 | 上下文超限，缺少具体入口，不能直接并入定时记忆根因 | #2885 收集堆栈后分流；关联旧 #2049，memory/LLM |
| 3F | close 后继续发送，任务生命周期缺陷 | #2883，与 34 合并修复，覆盖 appmirrord |
| 47 | 用户输入/业务拒绝候选；HTTPException 本身不足以认定正常 | #2888；skills，补状态码、detail 与捕获层后决定降级 |
| 69 | 本地认证数据库依赖繁忙，不能当外部 OAuth 错误或静默忽略 | 复用 #2555、#2489；auth，复核并发登记/数据库竞争及可重试反馈 |
| 60 | 运维/绑定配置失效候选：daemon 不存在，仍然是用户可见阻断 | #2888；agent-board，核对绑定生命周期与重新绑定提示，不能假成功 |
| 6P | 可预期断连候选，完整下游栈缺失 | #2887；Engine.IO，与 67 保留关联但不认定同根因 |
| 6N | 外部 LLM 503 busy 候选，需区分重试中和最终失败 | 父项 / LLM 集成负责人，关联旧 #2048；补重试次数与最终响应再决定 warning，最终失败仍可观测 |
| 6M | 业务终态竞争/输入拒绝候选：任务当前不能停止 | #2888；agent-board，检查停止结果与 HTTP/Socket 捕获层 |
| 6K | 产品缺陷：与 3A 同一记忆入口，provider 超限归一化不同 | #2885；共同预算入口修复，避免逐 provider 补丁 |
| 6J | 客户端输入候选：创建项目校验；需确认是否服务端生成了非法请求 | #2888；agent-board/web，补错误字段和响应码，不全局过滤校验异常 |
| 6H | 运维配置冲突，挂载拒绝是必要的安全保护 | #2889；sandbox/运维，只读核对权威目录与 Mounts，禁止自动删容器/目录 |

当前 18 项没有明确的独立性能告警样本；42 组中的性能分类必须等完整导出，不能从 timeout 标题推断性能根因。

## 实现不变量与覆盖面

### 镜像流（#2883）

`routes/_session_ws_proxy.py::pump_bidirectional` 独占两侧转发 task。任一方向完成、失败或父路由取消时，两侧都取消/等待完成，再返回或传播未知异常。正常断连只认 `WebSocketDisconnect`、`ConnectionClosed` 和 Starlette/Uvicorn 精确的已关闭 send/receive 错误；不再吞所有 `RuntimeError` 或所有 WebSocket 协议错误。同轮多个未知异常使用 ExceptionGroup 保留。

消费者是 `session_browser.py` 和 `session_app_mirror.py` 的首次连接及自愈后重连，共四个调用点。覆盖文本/二进制、客户端断连、上游断连、关闭时仍有待发帧、父请求取消。正常帧循环不新增计算、IO 或 task；只在结束时增加固定的两任务回收。不改变鉴权、自愈/重连策略或 daemon 能力。

### 路由 ACK（#2884）

`socket_session_route_proxy.py::_bind_forwarders` 保持现有 30 秒 ACK 预算。只有等待确认的 TimeoutError 返回内部 `{delivered: false}`，继续记 warning；未知错误和取消不改写成成功。上游 `SocketBridge._delivery_acknowledgement` 忽略这个明确失败结果，不生成 first_token_delivery 时间。成功无参 ACK 与重复 ACK 的现有语义保持，迟到 ACK 不写已完成 Future。

这是服务间送达计时信号，SDK 无需新增分支，不重发用户命令，不将超时记为确认送达；流式与回放共用同一 ACK 回调。

## 验证

- `PATH=/opt/homebrew/bin:$PATH uv run pytest -q -n 4 --dist loadfile --timeout=30 tests/test_session_ws_proxy.py tests/test_socketio_session_route_proxy.py tests/test_projection_delta_throttle.py tests/test_session_browser.py tests/test_session_app_mirror.py tests/test_llm_repair.py -m 'not process'`：373 passed（23.70s）。跨语言 history 对照也通过；初次运行被 PATH 中 Go 1.19 阻断，切至已安装 Go 1.26.4 后通过。process 标记的浏览器/真实子进程组合不在本次本地回归范围。
- 修改过的生产模块及测试 Ruff 通过；三个生产模块 Pyright 0 errors。
- 性能：CPython 3.12.7/macOS，同进程交替运行基线/候选，各 15 次，每次 100,000 个 128-byte 帧，空异步收发函数、不做网络 IO；中位耗时 18.363ms / 18.322ms，比例 0.998。证明纯转发热路径没有可测退化，不替代生产容量测试。代码检查没有新增同步 IO、逐帧任务或额外串行等待；gather 只在连接结束执行。

## 父项完成前仍需的证据

1. 导出原查询完整 42 组（保留查询时区/时刻、shortId、release、lastSeen、级别、事件 ID），逐项补齐缺失的 24 组与性能告警；不要把今天的累计 count 当窗口内 count。
2. #2885–#2889 与 #2050/#2555 按各自验收要求处理；父项补 6N 与已有修复的生产复核。
3. 发布后记录真实 release/commit，按相同环境和 `is:unresolved lastSeen:-24h` 窗口复查各关联组，并单独查询 resolved 组是否仍有新事件；只在有证据后更新/resolve，并记录对应 issue/PR。手工 resolve 不等于不再复发。

## CI 阻塞修复（#2891，2026-09-20）

历史定位对照测试在 CI 两次停于 `go test ./internal/server`，超过 pytest 的 30 秒限制。原准备步骤仅构建 Blade CLI，未准备 BA server 测试包；本机缓存曾掩盖首次编译成本。

CI 和 `local_check.sh` 均在 pytest 前执行 `(cd ba && GOWORK=off go test ./internal/server -run '^$')`，使用和用例相同的 Go 模块、构建选项与缓存，先完成测试包编译。准备失败直接让检查失败；不在准备阶段执行产品用例。四种历史请求仍在原 Python 分片执行，保留全部对照断言、默认 30 秒限制和原 marker/collection，不新增 skip。

本机 Go 1.26.4/macOS，使用独立空 `GOCACHE`（模块下载缓存保留）：首次准备耗时 17.63 秒；准备后完整定位对照用例耗时 7.76 秒，热缓存复跑 7.20 秒，均在 `--timeout=30` 下通过。这里验证构建准备与业务断言的预算分离，不把本机编译耗时当成 CI runner 的编译耗时。不涉及 Python 产品热路径改动。
