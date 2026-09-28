# 端口探测准备阶段的 IO 隔离

## 问题与范围

基线 main `87fc8852f`。关联 #2964，生产慢请求调查见 #2963。

`reconcile_app_dev_port_leases` 每 60 秒在事件循环里调用 `SessionIndex.list_all`
和逐会话的 `SessionRuntimeIndex.get`。它与交互入口 `_sandbox_listeners` 还直接
调用 `runtime_for_session`，冷路径涉及查库、文件路径处理和用户目录准备。
同步依赖延迟会拖住同一 worker 上的其他请求。

真实 SQLite 回归另发现巡检读取了不存在的 `SessionInfo.session_id`，应为 `id`。
当前代码遇到 app-dev 会话即退出，因此不能把尚未执行到的巡检 runtime 准备当作
本次生产卡顿的已证实根因。本次先恢复巡检，再隔离整条准备路径，避免修好字段后
把更多同步 IO 留在事件循环。

## 设计与不变量

- 将候选扫描提取为 `_app_dev_port_probe_sessions`，一次 `asyncio.to_thread`
  完成扫描与运行态筛选；用已有 solution filter 查 app-dev，再批量读取运行态，
  有候选时固定两条查询。按用户选一个 app-dev 沙盒，仍排除 daemon。
- 定时任务沿用 `worker_roles`：单 worker 正常运行，多 worker 只在 daemon
  worker 运行，避免每个进程重复扫描、Docker exec 与端口写入。无需新增环境变量。
- 交互探测、后台巡检都在线程内调用 `runtime_for_session`。该方法已有会话锁。
  异步命令/探测仍回到原事件循环 await，不在线程里另建 event loop。
- 后台只调用 `probe_existing_container`；不唤醒停止的容器。unknown 不回收，
  stopped 使用空监听集合，运行中保留探测到的监听端口。
- 保留单用户 runtime/探测失败不影响其他用户、交互准备失败返回 503 的语义。
- 不改变数据库 schema、端口策略、公开 API，不增加配置、缓存或重试机制。

## 覆盖与验证

调用方是后台定时器与端口申请/预览等交互请求，均复用以上两个探测入口。
没有变更 SDK、历史/流式投影或 daemon 能力。

`tests/test_port_probe_io_boundaries.py` 使用真实 SessionIndex/SessionRuntimeIndex
和 SQLAlchemy SQL 事件确认查询在线程执行；覆盖真实 SessionInfo 字段、同用户去重、
daemon/非应用会话过滤、running/stopped/unknown、单用户准备失败和交互 503。
另验证扫描查询数和 single/daemon/http 三种 worker 的执行归属。测试不以长 sleep 等待状态。

执行：

```bash
uv run pytest -q tests/test_port_probe_io_boundaries.py tests/test_sandbox_listener_probe.py tests/test_server_async_blocking_scan.py tests/test_server_sessions_routes.py
uv run ruff check server/src/blade_agent/server/app.py server/src/blade_agent/server/routes/sessions.py tests/test_port_probe_io_boundaries.py
```

结果：88 passed、1 skipped（既有用例），ruff 通过。

本地隔离实验：runtime 准备注入 80ms 同步延迟；巡检 8 个会话、4 个用户，列表
注入 20ms、每次绑定查询（含批量查询）5ms，1ms ticker 测最大调度间隔，每场景各 5 轮。
从基线与修改后源码 AST 提取原函数执行；基线仅先纠正 `session_id` 字段，使两边
完成同样探测。列表、runtime、探测调用次数一致，绑定查询从逐条 8 次降到批量 1 次。

| 场景 | 修改前最大停顿中位数 | 修改后 |
| --- | ---: | ---: |
| 交互端口探测 | 85.765ms | 1.414ms |
| 后台端口巡检 | 168.440ms | 1.633ms |

原始脚本与结果在 `~/artifacts/port-probe-20260922/benchmark.py`、`results.json`。
这是注入延迟的隔离实验，不是实际 PostgreSQL/Docker 吞吐测试或生产 SLO 保证。

## 未包含的工作

不部署或重启生产，不宣称关闭 #2963 的全部问题。已在 main 合入的 #2923、#2928、
#2936 仍需随部署复验。GeoLibre 重复 env 请求已追到外部应用安装的旧 SDK 构建：
其 `onSessionReady` effect 依赖内联回调，回调更新文件列表后再次触发；main 的
#2460 已按会话实例去重。该应用需要更新 SDK，不能仅升级服务端解决，也不应在
服务端添加掩盖调用侧循环的业务限流/缓存。
