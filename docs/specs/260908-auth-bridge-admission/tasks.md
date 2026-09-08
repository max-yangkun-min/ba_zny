# 实施与验证

- [x] 核对生产分流、whoami内部边界与所有缓存/resolver消费链。
- [x] 实现HTTP20与缓存刷新20两套独立容量、真实断连与共享等待者生命周期。
- [x] 贯通Go鉴权出口、普通HTTP、媒体、扩展、WS与Socket.IO的繁忙语义。
- [x] 保持原CORS来源/凭据策略，公开Retry-After。
- [x] 完成离线容量对照、真实TCP断连、stale/singleflight/取消及协议回归。
- [x] 扩展refresh区分429与凭据失效；SDK和内置Web共享Socket.IO busy重试与timer清理。
- [ ] 完成最新head本地review、CI与线上评论处理。

真实生产负载/SLO和完整平台公平性仍由#2435后续切片追踪。
