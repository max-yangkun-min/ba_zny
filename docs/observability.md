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

## 关键指标

- `blade_agent_chat_active`
- `blade_agent_chat_started_total`
- `blade_agent_chat_completed_total`
- `blade_agent_chat_duration_seconds`
- `blade_agent_stage_duration_seconds`
- `blade_agent_llm_delta_chars_total`
- `blade_agent_stream_first_delta_seconds`
- `blade_agent_socket_payload_bytes`
- `blade_agent_frontend_latency_seconds`
- `blade_agent_event_loop_lag_seconds`
- `blade_agent_pyroscope_enabled`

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
