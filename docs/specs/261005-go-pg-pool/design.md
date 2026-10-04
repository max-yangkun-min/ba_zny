# PG 连接池复用与预算（#3305）

在 #3298 / #3300 限制池8之后，用户决定将 Go 上限提高到20并保留突发连接。只调上限不够：box PG60上观测到 Python 空闲45、Go空闲2、Hub/OS空闲6，已经占53条客户端连接。

## 设计与所有权

`ba/internal/db/db.go::Open` 对 PG 设置 max open/idle均20，空闲10分钟回收、存活1小时轮换。池按需建连，不预热；短时间相邻突发保留容量，长时间不用归还预算。超额仍按原调用方context排队，不增加重试或鉴权缓存。超时不能保证早于所有未知网络设备的断开；现用pgx v5.5.5的`ResetSession`会检查关闭连接并在超过1秒的复用检查间隔执行Ping，返回ErrBadConn交由sql.DB替换坏连接。

全仓非测试`sql.Open`/`db.Open`扫描：网关`server.Run`只调用一次Open，鉴权、会话读写、userprefs、agentboard、topicassets、sandboxports、runner consumer及maintenance均接收同一database。session console的节点锁/采样库、visits另开SQLite，不占PG。独立`ba/cmd/runner`仅连接Redis及已有内部server API，PG预算为0；不为它新建池或新增Go→Python调用。

`host/db.py::_make_engine`仅将既有非SQLite池5+5改2+1，继续同URL每进程复用engine、保留pre_ping。SQLite不变。这是解决真实共享PG容量问题的最小常量调整（I6），不引入worker比例计算或配置。

## 全局预算

| 部署 | Go网关 | 独立runner | Python HTTP | Python daemon | 主池峰值 |
|---|---:|---:|---:|---:|---:|
| 默认1 HTTP worker | 20 | 0 | 3 | 3 | 26 |
| box 8 HTTP worker | 20 | 0 | 24 | 3 | 47 |
| 16 HTTP worker | 20 | 0 | 48 | 3 | 71 |

box PG60，superuser_reserved_connections=3，Hub/OS实测6：8worker主池47+6+3=56，剩余4可用于诊断及短时advisory lock连接。空闲主池最多20+9×2=38，连其他服务6为44。默认部署按PG60及其他服务6算26+6+3=35。旧box主池上限8+9×10=98；只改Go20则110，不能成立。

这些是主池预算，不是全局硬保证：迁移/advisory lock的NullPool连接、其他服务增长、第二个网关、更多worker会额外占用。16worker已超60，应提升部署PG容量或减少worker；不要把本次8worker样本当容量保证。更全面的worker预算仍由#2686跟踪，本PR只关联不关闭它。

## 验证与边界

Go db/users/server/consumer定向race及vet；Python既有db repair/user batch用例、ruff、Pyright。真实box-stack-test验证32突发、4并发、PG连接PID和backend_start跨突发复用、撤销PAT立即401。证据随PR补充。

I1、I3–I5不涉及协议/分片/启动准备/转发变动；I2、I7无新env/版本校验/CI job/常量测试。本PR不做Python结构重构、全局跨服务配额、鉴权语义修改或生产部署。

## box验收结果

2026-10-05仅替换box-stack-test挂载的ba二进制及host/db.py并重启box-ba，runner未改动，两容器healthy。4并发20请求全部200，最大160ms；四轮32突发128请求200×88/429×40，无500/503，最大611ms（既有每用户20在途限制保留）。随后撤销测试PAT，4+32+32共68请求全部401，最大38ms；恢复后20请求全部200。

突发结束两次快照均Go源socket20、Agent PG backend38；第二次沿用20/20源socket及38/38 backend PID与backend_start。Go池metrics也是open20/idle20/in_use0；PG其他服务6，稳态总客户端44（观测查询临时另占1）。通过/proc的socket inode核对进程所有权，再查pg_stat_activity；Docker端口代理改写client_port，所以不以两侧端口相等错误归属。外部完整原始记录位于task-6/e2e/pgpool-*。

未验证：多Go实例、16worker、其他服务峰值、NullPool并发持锁耗尽余量、Python长事务/高负载池等待、10分钟idle与1小时lifetime实时时钟回收、真实PG断连/网络中间件、混合PAT及SQLite实机。本次限于已确认的8worker测试拓扑，不关闭#2686。
