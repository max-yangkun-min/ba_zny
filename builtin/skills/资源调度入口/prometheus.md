
# Prometheus 监控数据接入

## 目标

在已注册的 Prometheus 数据源上执行只读查询，用于 SRE 排障、业务指标分析、
告警值核对等场景。所有动作都是幂等 HTTP GET，不会修改服务端状态。

## 适用场景

- 查某个服务当前 QPS / 错误率 / 延迟
- 回放过去一段时间某指标的曲线
- 发现集群里有哪些可查的指标名
- 检查哪些采集目标（exporter）挂了

## 配置字段

用户在注册数据源时需要填写：

| 字段 | 必填 | 说明 |
|---|---|---|
| `base_url` | 是 | Prometheus 服务地址，例 `http://prom.local:9090` |
| `auth_type` | 否 | `none`（默认）/ `basic` / `bearer` |
| `username` | 否 | basic 认证用户名 |
| `password` | 否（secret） | basic 认证密码 |
| `bearer_token` | 否（secret） | bearer 认证 token |
| `timeout` | 否 | 查询超时秒数，默认 30 |
| `verify_ssl` | 否 | 是否校验 HTTPS 证书，默认 true |

## 支持的动作（全部只读）

### 1. `test_connection` — 连通性探测

```
GET {base_url}/api/v1/query?query=1
```

- 故意打真实的查询 API（不是 `/-/healthy`），这样反代只开健康不开 API 的情况也能被发现
- 响应必须是 HTTP 200 且 `status=="success"` 才算通过
- 用于注册后的连通性验证 & 周期健康检查

### 2. `query` — 即时查询 (instant query)

```
GET {base_url}/api/v1/query
    ?query=<PromQL>
    &time=<RFC3339 or Unix seconds, optional>
```

参数（JSON）：

```json
{
  "query": "up{job=\"node\"}",
  "time": "2026-04-23T10:00:00Z"   // 可选，默认为现在
}
```

返回片段：

```json
{
  "status": "success",
  "data": {
    "resultType": "vector",
    "result": [
      { "metric": { "__name__": "up", "job": "node" },
        "value": [1703600000, "1"] }
    ]
  }
}
```

### 3. `query_range` — 范围查询（画图/趋势）

```
GET {base_url}/api/v1/query_range
    ?query=<PromQL>
    &start=<time>&end=<time>
    &step=<duration>
```

参数（JSON，全部必填）：

```json
{
  "query": "rate(http_requests_total[5m])",
  "start": "2026-04-23T00:00:00Z",
  "end":   "2026-04-23T01:00:00Z",
  "step":  "15s"
}
```

- `start` / `end`：RFC3339 或 Unix 秒
- `step`：采样步长，如 `15s` / `1m` / `5m`
- 约束：`(end - start) / step` 建议 **< 11000**，超过会被 Prometheus 拒绝

### 4. `list_metrics` — 发现可用指标

```
GET {base_url}/api/v1/label/__name__/values
```

- 无参数
- 返回指标名字符串数组，用于自动补全或指标盘点

### 5. `list_targets` — 查看采集目标健康

```
GET {base_url}/api/v1/targets?state=<active|dropped|any>
```

参数（JSON）：

```json
{ "state": "active" }   // 可选，默认 active
```

- 排障第一个该看的接口：哪些 target `health="down"`、`lastError` 是啥

## 认证说明

| auth_type | 请求头 |
|---|---|
| `none` | 不发 `Authorization` |
| `basic` | `Authorization: Basic base64(username:password)` |
| `bearer` | `Authorization: Bearer <bearer_token>` |

## PromQL 常用模式速查

| 目的 | 表达式 |
|---|---|
| 节点 CPU 使用率 | `1 - avg by(instance)(rate(node_cpu_seconds_total{mode="idle"}[5m]))` |
| 节点内存可用率 | `node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes` |
| 请求 QPS | `sum(rate(http_requests_total[1m]))` |
| p99 延迟 | `histogram_quantile(0.99, sum by (le)(rate(http_req_duration_seconds_bucket[5m])))` |
| 5xx 错误率 | `sum(rate(http_requests_total{status=~"5.."}[5m])) / sum(rate(http_requests_total[5m]))` |
| Pod 重启次数 | `increase(kube_pod_container_status_restarts_total[1h])` |

## 注意事项

- **只读**：本 skill 不提供写入/删除能力。Prometheus TSDB admin API（`/api/v1/admin/tsdb/*`）
  默认关闭，本 handler 也不暴露。
- **超时**：复杂查询可能超 30s，按需把 `timeout` 调大
- **数据点密度**：`query_range` 的 `(end-start)/step` 过大会被拒，画大时间跨度的图要调粗 `step`
- **凭证分流**：`password` 和 `bearer_token` 是 secret（存 `secrets_json`，不会回显），
  `username` 是普通 config；注册时 handler 会强校验凭证一致性
  （`auth_type=basic` 必须有 `username`，`auth_type=bearer` 必须有 `bearer_token`）
- **URL 安全**：`base_url` 不允许内嵌 `user:pass@host`，会在注册时被拒绝
- **响应严格校验**：只有当响应是 dict 且 `status=="success"` 时才算成功；任何
  HTTP 200 但非 Prometheus 形状的响应（如鉴权网关的 `{"message":"login required"}`）
  都会被判定为失败
