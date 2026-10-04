# PAT 页面突发请求的 PostgreSQL 连接边界（#3298）

## 根因与方案

box 的 PG `max_connections=60`，同时承载 8 HTTP Python worker、daemon、Go 网关及 runner。相同 PAT 的 32 请求突发使 Go 默认无上限连接池尝试同时打开约 30 条连接，`CheckPAT` 在 55–102ms 返回 `SQLSTATE 53300: too many clients already`，此时 `ctx.Err()` 为 nil，池 WaitCount 为 0。不是 2 秒鉴权预算耗尽。4 并发正常。

在 `ba/internal/db/db.go::Open` 把 PostgreSQL 池固定为最多 8 条连接。多余查询由 database/sql 排队，沿用调用方 context 的取消与超时；SQLite 保持单连接。该入口由 Go 网关使用，runner 的独立池不在本次变更范围。共享池同时覆盖本地 PAT 检查、用户映射、会话查询，避免仅合并同 token 查询后在下一个阶段再次耗尽 PG。

不缓存 PAT 状态，不增加 singleflight、重试、环境变量或鉴权预算。吊销提交后开始的查询读取最新状态，额外缓存延迟为 0；已经读取状态的在途请求不追溯撤回。数据库不可读仍失败关闭，鉴权最多等待原有 2 秒预算（用户映射另有 500ms 子预算）。8 条上限是进程级边界，并不保证任意多实例或其他服务占满 PG 时仍能成功。

## 覆盖与验证

Go 的 REST credential chain 与所有使用同一 DB 的 Go 查询共用连接边界；Python/Socket.IO 鉴权没有改动。检查现有事务用其 tx/conn 查询，不在持有全部池连接后嵌套等待新连接；会话控制台用独立 SQLite store。

验证实际 box 原路由 4 并发与 32 突发、有效/吊销/恢复 PAT；定向 db/users/server 测试与 race/vet。常量配置不新增镜像断言测试或 CI job，真实 PG 复测作为回归证据。box 修复前两轮 32 请求分别为 13×200/19×503、9×200/22×503/1×500；修复后与恢复后的四轮共 128 请求均仅 200/429，无 503/500。429 来自既有 `ordinaryUser=20`，不扩大本项到改变容量策略。正常 4 并发连续五轮 20 请求全部 200。吊销后 4+32+32 共 68 请求全部 401，恢复后立即成功。临时独占锁阻塞 PAT 表 4 秒时，4 请求约 2.04 秒全部 503，解锁后 4 请求全部 200，证明失败不放行和恢复。db/users/server 定向及 race/vet 全部通过，box healthy/restart=0，池 max_open=8。临时诊断日志已撤掉。

## 非目标与限制

不改 Python 连接池、PG 服务容量、runner 独立池、业务路由、权限、历史/流式投影或部署配置。未验证多 Go 实例同时突发、不同 PAT 混合负载、长事务持续占满池和真实数据库掉线重连；这些仍受原有超时及失败关闭约束。#3262 I1–I7 保持：无协议变化、环境变量、版本校验、Python 投资、CI job 或分片变动，独立可回滚。
