# Go 网关 WebSocket 指标分离

## 问题与目标

代理族同时承载普通 HTTP 与 WebSocket。现有 HTTP 耗时直方图按完整 handler 生命周期计时，成功升级后的连接寿命把代理接口的 p95/p99 推高。保留现有 route 分类和全量请求计数，仅将成功升级的 WebSocket 寿命从 HTTP 耗时中分离。

## 指标口径

- `blade_agent_go_http_requests_total` 继续计数全部请求，包括升级成功与失败。
- `blade_agent_go_http_request_duration_seconds` 记录普通 HTTP 和升级失败的 HTTP 响应；成功升级不进入这个指标。
- 新增 `blade_agent_go_websocket_connection_duration_seconds{route}`，只记录成功升级的 WebSocket 完整连接寿命。route 沿用现有有界分类，不引入 session、端口或 URL 标签；单独采用最长 3600 秒的桶。
- 成功升级以请求 `Upgrade: websocket` 且响应状态 101（包括直接 hijack）判定。普通 HTTP 或失败升级仍保留在 HTTP 直方图。

## 展示与验证

接口延迟面板继续过滤 Socket.IO 轮询，同时保留两个代理族的普通请求。连接寿命面板分别展示 Socket.IO 轮询与 WebSocket 寿命。测试验证同一代理 route 的升级请求只增加连接寿命样本、普通请求只增加 HTTP 耗时样本；Go 指标测试和看板生成脚本通过。

## 范围

本次不改变 Python 的 SSE 指标口径，也不调整既有 HTTP 指标名称或标签。
