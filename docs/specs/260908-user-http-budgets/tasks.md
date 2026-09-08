# 实施与验证

- [x] 核对 nginx 分流、whoami、Go 原生 handler 和 Python/API key/cookie/query token 的可信身份出口。
- [x] 实现独立容量池、同请求幂等登记和完整响应生命周期释放。
- [x] 接入控制/停止精确路由与有限 HTTP transport 池，保留真实 WebSocket 生命周期语义。
- [x] 贯通 429/Retry-After 和既有 CORS 配置，增加有界聚合日志。
- [x] 完成普通请求、冷登录、洪峰/其他用户、取消/流式、身份入口回归与容量候选实验。
- [x] 修正真实健康检查及浏览器扩展停止分类，验证控制池自身仍有界。
- [x] owner源端在routing DB前共用全局lease，补齐body/取消释放、本地不双计费及精确raw WebSocket传输池回归。
- [x] 正常合并B1最新断连/刷新生命周期修复，区分HTTP名额与独立刷新任务上界并完成组合回归。
- [x] 覆盖慢license前的用户登记与模板媒体query-key入口，核对直接身份调用及混合凭据优先级。
- [ ] 完成独立本地 Code Review、PR 和 CI。
- [ ] 部署后采集真实负载与 SLO，继续 #2435 的 QPS、公平排队及集群级容量工作。
