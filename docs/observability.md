# Blade Agent 可观测性运行说明

## 目标

长期在线监控需要同时回答四个问题：

1. 系统是否变慢。
2. 一次慢请求慢在哪个阶段。
3. 慢阶段里具体哪个函数或调用栈耗时。
4. 流式输出从模型到用户界面之间在哪一段损耗 token/s。

因此本项目采用三层能力：

- `/metrics`：Prometheus 指标，负责长期趋势和告警。
- tracing：现有 tracing provider 体系，负责 chat / LLM / tool 生命周期证据。
- profiling：服务器环境使用 Pyroscope；盒子环境使用 `py-spy` 按需采样。

## 服务器环境

服务器环境推荐部署：

- Prometheus + Grafana：抓取 `http://blade-agent:8020/metrics`。
- Tempo 或 Jaeger：通过 OpenTelemetry OTLP 接收 trace，下钻单次慢请求。
- Pyroscope：定位高 CPU 函数和慢调用栈。
- Loki：收结构化日志，通过 `trace_id` / `session_id` / `chat_run_id` 关联。
- Langfuse / Helicone：保留 LLM 语义层分析。

OpenTelemetry 配置：

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318
OTEL_SERVICE_NAME=blade-agent
```

当前 OTel span 边界覆盖 `chat.run`、pre-chat 阶段、`llm.request`、`tool.run`。这些 span 用于定位慢在哪个架构阶段；具体函数仍由 Pyroscope / `py-spy` flamegraph 定位。

Pyroscope 配置：

```bash
PYROSCOPE_SERVER_ADDRESS=http://pyroscope:4040
PYROSCOPE_APPLICATION_NAME=blade-agent
PYROSCOPE_SAMPLE_RATE=100
```

未配置 `PYROSCOPE_SERVER_ADDRESS` 时，profiling 不启动，主流程 fail-open。

## 盒子环境

盒子环境不常驻 Grafana / Tempo / Pyroscope / Loki。默认保留轻量证据：

- `/metrics`：由巡检脚本抓取 Prometheus 文本快照。
- `BLADE_TRACE_JSONL_PATH`：写入 diagnostic JSONL span 文件。
- 本地 JSONL 日志。
- `py-spy`：镜像内预装，现场慢请求或高 CPU 时按需采样。

建议配置：

```bash
BLADE_TRACE_JSONL_PATH=./logs/traces.jsonl
```

采集诊断包：

```bash
BASE_URL=http://127.0.0.1:8020 \
SERVER_LOG_PATH=./logs/server.log \
BLADE_TRACE_JSONL_PATH=./logs/traces.jsonl \
PROFILE_SECONDS=60 \
scripts/collect_observability_diagnostics.sh
```

输出形态：

```text
blade-agent-diagnostics-*.tar.gz
  metrics/
  traces/
  logs/
  profiles/
  manifest.json
```

## 指标定义与解读

指标名、标签和桶定义以 [Python HTTP metrics](../server/src/blade_agent/server/http_metrics.py)、
[Python observability](../server/src/blade_agent/server/observability.py)、
[Go metrics](../ba/internal/metrics/) 与 [runner observability](../ba/internal/runner/observability/)
为准。当前实例的 `/metrics` 提供实际暴露内容。以下说明各指标的统计口径及解读方法。

### HTTP 两层粒度的区别

同一批 HTTP 请求由两个指标记，不是重复：

- `blade_agent_http_request_duration_seconds{route,method}`：`route` 是**路由族**
  （例如 `sessions` / `agent-board` / `observability`），回答「哪个区域慢」。
  它是 Go 网关 `blade_agent_go_http_request_duration_seconds` 的对照物，但**两边只在
  一部分族上取值相同**（见下）。
- `blade_agent_http_endpoint_duration_seconds{endpoint,method,status}`：`endpoint` 是
  **路由模板**（`/api/sessions/{session_id}/messages`），回答「哪个接口慢」，并带
  `status` 以便把慢的 401/404 和慢的 200 分开看。

**两层对比有两重口径差异，缺一不可。**

其一，**标签对不上**。Go 的 `RouteLabel`（`ba/internal/metrics/middleware.go`）和 Python 的
`request_route_family`（`server/src/blade_agent/server/http_admission.py`）是两个独立的
分类器，只在一部分族上取值相同：`/api/solutions/...` 在 Go 侧是 `api-other`、Python 侧是
`other`，`/app-proxy/...` 是 `published-app-proxy` 对 `other`，`/health`、`/proxy/...`
同理。不限定族就会把「`api-other` 网关」和「`other` Python」两条毫不相关的曲线并排画在同
一个面板里。面板用 `build_ba_http.py` 的 `_SHARED_ROUTE_FAMILIES` 限定到对得上的族；**改
任一侧分类器时要同步这份名单**。根治办法是两个分类器共用同一张映射表，尚未做。

其二，**请求总体不同**，即使族名对上也存在。Go 侧覆盖全部网关请求（包含它本地答的
static / health / 404），Python 侧只覆盖转发给 uvicorn 的那部分；同一个 route 族里混有
两类请求时，两边的平均值属于**不同的请求总体**，相减得到的是流量构成差异，甚至会得到
负数（实测 `sessions` 族就是 −2978 ms）。

所以两层曲线**只能各自看趋势**：既不能相减，也不能从两条线的相对高低反推时间花在哪一层。
面板里的「两层请求量对比」用于确认某族是否大部分由网关本地回答，它揭示口径差异，不能
纠正它。

**长连接（Socket.IO 轮询 / SSE）不计入逐接口指标**。它们的时长是连接寿命而不是接口延迟
（`ping_interval` 60s，见 `app.py`），混进来会同时拉偏平均值和分位数。route 族指标仍然
记录它们，所以「谁占着连接」依旧看得到。没有路由模板的请求在逐接口指标里带 `unrouted:`
前缀，面板用 `endpoint!~"^unrouted:"` 过滤。

Go 网关的 `socketio` 轮询仍按 handler 完整生命周期计时，最高有限桶 60s。
成功升级的 WebSocket 则单独计入 `blade_agent_go_websocket_connection_duration_seconds`，
不再混入 HTTP 延迟直方图；普通代理请求仍保留在 HTTP 延迟里。

**面板里任何读作「延迟」的数字都不含 `socketio`**，`GO_LATENCY_ONLY` 统一负责：概览的
p95 / p99、按 route 分组的平均耗时 / p95 / p50 / p99 全部带上它。按 route 分组时它本来是
独立曲线、不污染别的族，但它贴在 60s 的样子与「p95 抬升 = 少数用户被拖慢」的读法直接冲突，
看板上没法要求每个人记住哪几条曲线要换一种读法。连接寿命本身有价值，所以单独给了「长连接
寿命（Socket.IO 轮询）」一个面板，而不是丢掉。

**只排 `socketio`，不排两个代理族。** `sandbox-port-proxy`（`/proxy/...`）与
`published-app-proxy`（`/app-proxy/...`）同时承载普通 HTTP 与 WebSocket。网关按成功升级的
状态分开记录，因此代理族留在延迟面板里只展示普通 HTTP，WebSocket 在「长连接寿命」面板
里展示。SSE 仍按所属 API 族计时，未在本次改动中分离。

计数口径（「入口 QPS」「错误率」「各接口 QPS」「各接口错误 QPS」）保持全量，长连接本来就该
计入。「各接口错误 QPS」是每秒失败请求数、不是失败占比；占比看概览的「错误率」。

这个排除会连带影响**请求量**：面板的「接口 QPS」取自逐接口直方图的 `_count`，所以成功的
SSE 响应也不在其中（`env` 检查、`solution-layout` build-stream 等）。要看这些接口的请求
量，用 route 族的 `blade_agent_http_requests_total`——它无条件计数，覆盖全部请求。流式接
口的**错误**响应一般是 JSON 而不是 `text/event-stream`，仍会正常计入逐接口指标。

两条关于标签的约束，改动前必读：

- **endpoint 只能取路由模板，不能取原始路径。** 原始路径带 session id、project id、
  文件名，每个请求都会新开一条 series，标签空间无界增长，在真实流量下会把
  Prometheus 撑爆。指标里的 `{session_id}` 是模板字面量，不是真实 id。
- **路由模板总集固定，所以基数有界。** 当前 601 个 method+模板组合，乘上常见状态码约
  3600 条 series 上界（旧 route 指标约 1080）。**它不随流量增长**——这是可以接受的关键。
- **bucket 数量是硬预算，不是调参偏好。** 每个组合占一条 bucket 行 + `_sum`/`_count`/
  `_created`，601 组合 × 6 状态码 × 每个 17 行 ≈ 6 万行。Go 网关拒收超过
  `maxPythonMetricsBytes`（8 MiB，见 `ba/internal/metrics/python.go`）的 Python 暴露体，
  且一旦超限会丢掉**整个 worker** 的指标——是所有 Python 指标一起消失，不只是新指标。
  实测按 14 个 bucket 算为 8.4 MiB、已超限，因此这里只用 7 个 bucket（估算 5.7 MiB，
  留 2.3 MiB 余量，最高有限上界 30s）。**改这个指标的 bucket 或标签后必须重新估算
  体积**，超限不会报错；`tests/test_http_metrics.py` 里有锁住该预算的用例。
- **逐接口指标的 status 标签必须收敛，不能直接用上游状态码。** `/app-proxy/{label}` 与
  `/app-proxy/{label}/{path:path}` 把用户已发布应用返回的状态码原样透传
  （`session_port_proxy.py`），那不是我们能控制的输入。直接入标签，一个会变状态码的应用
  就能为每个码新开一整组 bucket 行，把暴露体推过上面那条 8 MiB 线。收敛在
  `http_metrics.py` 的 `status_label()`，**按来源分两档**：

  - **平台自己的响应**保留注册表（`http.HTTPStatus`）里的精确码 + 499（nginx 语义，本服务
    会返回）。区分 401 / 404 / 422 正是这个指标带 status 的理由；手写短名单会在某个 handler
    开始返回 415 / 416 / 501 / 重定向时静默降级，所以用注册表而不是短名单。
  - **上游产生的响应**一律只留 `4xx` 这类分级。这一侧的状态码由对方决定，不是我们的输入：
    若也按注册表保留，一个上游就能遍历 63 个标签 × 方法数，把暴露体推出 6 MiB 预留。别人
    服务的精确码本来也不是这个看板能解读的，分级已经回答了「上游是不是在报错」。

  透传上游状态码的有三族，识别方式见 `_UPSTREAM_PATH_PREFIXES` / `_UPSTREAM_TEMPLATE_PREFIXES`：

  | 路由 | 上游 | 识别 |
  |---|---|---|
  | `/app-proxy/...` | 用户发布的应用（`session_port_proxy`） | 请求路径 |
  | `/api-registry/...` | 技能商店（`routes/registry.py`） | 请求路径 |
  | `/api/sessions/{session_id}/hub/...` | Hub 知识库（`routes/hub_kb.py`） | 路由模板（路径带 session id，无稳定前缀）|

  **新增透传上游状态码的路由时要加进这份名单**，漏了不会有任何现象，暴露体只是悄悄变大
  直到网关丢弃这个 worker。

  上游侧因此有个与对方行为无关的上界：endpoint 数 × 方法数 × 6 个分级。`_STATUS_CLASSES`
  与 `_PROXY_METHOD_COUNT` 就是给预算用例引用的，用例按这两个数算最坏情况，并反向断言
  「上游侧若保留精确码会击穿预算」——否则那个上界的推导会悄悄失效。

  `blade_agent_http_requests_total` 与逐接口指标共用状态标签规则：平台自己的已注册状态码
  保留精确值，用户应用等上游透传状态收敛到 `1xx`–`5xx` 或 `other`。现有面板和生产
  provision 文件没有按此计数器的精确状态码筛选；总量与错误率仍可按分级汇总。
- **catch-all 路由必须排除。** `/api/{full_path:path}`（API 404）与
  `/{full_path:path}`（SPA 兼静态资源）会接住一切未命中路径，按模板记就会合成一个巨大
  的桶、盖住真实分布，所以它们回退到 route 族。名单在
  `server/src/blade_agent/server/http_metrics.py` 的 `_CATCH_ALL_PATHS`，新增 catch-all
  路由时要同步——漏一个不会报错，只会多一个混淆桶。

面板：`docs/observability/dashboards/ba-http.json`（Grafana uid `ba-http`）。改面板先改
同目录的 `build_ba_http.py` 再重新生成，不要直接编辑导出的 JSON。

`blade_agent_socket_payload_bytes` 统计的是 `ensure_ascii=True` 下的序列化体积，与
`python-socketio` 真正发送时的编码口径一致（`packet.py` 用 `json.dumps(data,
separators=(',', ':'))`）。非 ASCII 内容因此按 `\uXXXX` 转义后的 6 字节/字符计，
而不是 UTF-8 的 3 字节。#1582 之前这个指标按 `ensure_ascii=False` 计，所以历史数据
在该 PR 上线处会出现一个向上的台阶，中文为主的会话约 2 倍——是口径变化，不是流量变化。

## Trace 与 profiling 入口

服务器环境：

- Tempo / Jaeger 入口：查询 `service.name=blade-agent`，用 `blade.session_id` 或 `blade.chat_run_id` 过滤。
- Pyroscope 入口：查询 application `blade-agent`，按同一时间窗口查看 CPU / wall-time flamegraph。

盒子环境：

- Trace 入口：诊断包内 `traces/spans.jsonl`，按 `session_id` / `chat_run_id` 搜索。
- Profiling 入口：诊断包内 `profiles/py-spy-*.svg`。

## 定位路径

典型慢请求排查路径：

```text
Grafana 告警 / 慢请求列表
  -> Tempo/Jaeger 查看慢在哪个 span
  -> Pyroscope/py-spy 查看同一时间窗口 flamegraph
  -> 定位具体函数或调用栈
  -> Loki / JSONL 日志补上下文
```

注意：Tempo / Jaeger 只能定位慢阶段；具体慢函数和高 CPU 函数必须依赖 Pyroscope 或 `py-spy` 的 profiling 结果。

## 文件日志与收尾失败排查

Python 文件日志由 [file_logging.py](../server/src/blade_agent/server/file_logging.py)
后台写入，共享文件的轮转使用跨进程锁；每个 worker 独立创建后台线程。
默认文件位置及 `SERVER_LOG_PATH` 解析见 [app.py](../server/src/blade_agent/server/app.py)。
容量与保留份数以 handler 的默认参数为准。超过阈值时保留当前文件和编号备份，
单条记录可以使文件略超阈值；已有超大文件在下一次写入时轮转，最迟经过保留份数次轮转淘汰。
文件队列有界，磁盘持续跟不上时溢出由标准 `QueueHandler` 错误路径报告到 stderr，
不会阻塞事件循环等待文件锁；正常退出会排空队列，强制杀进程可能丢失尚未写入的记录。
Uvicorn 和 Blade 原有控制台输出保留。Docker 的 stdout/stderr 日志限制与这些文件独立，
两者都要保留容量治理；不应再让外部轮转器同时重命名同一个应用日志文件。

收尾生成的退避由 Go 持久化，策略见
[finalization_retry.go](../ba/internal/runner/consumer/finalization_retry.go)。
`session_finalization_retry` 保存任务身份、失败次数、规范化错误类别及下次时间（Unix 毫秒），
可与 `session_pending_finalization` 联查。正在生成时该时间表示崩溃恢复租约；
已有持久生成结果的任务不需要重新调用模型。模型配置或鉴权修复后，原任务会在下次到期时自动恢复，
无需修改历史、冻结输入或删除 pending。手动 finalize 与周期扫描使用同一约束，手动调用成功不代表
仍在等待退避的任务已经完成。正常等待记忆审核条件不计为失败。
