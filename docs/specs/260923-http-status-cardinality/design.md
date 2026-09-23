# HTTP 请求计数器状态标签收敛

## 问题

`blade_agent_http_requests_total` 直接使用响应状态码。应用代理等路由会透传用户服务的任意状态码，单个上游可持续增加 Prometheus series，最终可能使 Python 暴露体越过网关的 8 MiB 上限。

## 指标契约

路由族计数器与逐接口耗时指标共用 `HTTPMetrics.status_label()`：平台自身产生的注册状态码及 499 保持精确值；被标记为上游透传的响应只保留 `1xx`–`5xx` 或 `other`。计数器名称、route/method 标签及请求总数不变。此变更只影响透传响应的 `status` 标签。Go 网关自己的计数器不在本次范围。

已核查仓库看板与 production-app 的 `/opt/obs-stack/grafana/provisioning`、`/opt/obs-stack/prometheus`：没有按 Python 此计数器的精确 `status` 筛选的面板或告警；现有相关面板按 route 聚合。未来若新增精确码告警，应使用平台路由或应用侧指标，不能假定上游状态保留精确码。

## 验证

同一代理 route 返回非标准 451 时，计数器只增加 `4xx` 样本；平台 404 仍保留精确码。HTTP 指标测试通过。`status_label` 仅做整数区间和有界集合判断，不新增同步 IO 或事件循环等待。
