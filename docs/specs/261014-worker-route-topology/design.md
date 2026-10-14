# Worker 拓扑变化后的会话归属恢复（#3572）

## 问题与边界

容器 HTTP worker 使用 `http://127.0.0.1:<port>` 持久化归属。缩容后旧端口消失，HTTP 与 Socket 的统一归属查询仍返回旧地址，投递失败。PA 已收到 accepted 后若 resumeQueue 失败，还会错误保留 uncertain。

本 PR 完整处理 #3572 的容器启动路由恢复与 PA 接收状态。不会处理模型余额不足、发布镜像或修改线上数据库；不会为任意外部多实例服务增加健康探测或自动接管。共享同一数据库的多容器不能用各自的 loopback URL 区分实例；此类部署必须使用可区分的服务 URL。

## 实现

使用 entrypoint 已导出的 INTERNAL_PORT / PYTHON_WORKERS 推导 HTTP worker 列表，不新增环境变量。lifespan 在 Socket 启动、runner/队列恢复和监听请求之前，在线程中调用共享准备。多 worker 由 daemon worker 通过 prepare_once 单点准备，其他 worker 等待对应拓扑指纹；单 worker 自行准备。所有 worker 清空本地归属缓存。

只更新表中 entrypoint 格式的 loopback 归属且端口已不在当前列表的行，统一迁到主 HTTP worker。仍存活的归属、外部 URL、带路径的 URL、没有归属的会话均不变。一次 UPDATE 原子提交，只更新缺口，重复启动不改 updated_at。无需 schema 迁移。该迁移要求旧容器 worker 已停止，与容器重建流程一致；不支持边处理请求边迁移。

HTTP、Socket 与 Go 查询继续使用同一持久化归属。迁移不修改历史、请求 ID、队列内容/暂停原因、会话运行环境，不触发业务重投或自动续跑。扩容保留已有分配，退役端口的会话集中在主 worker，后续新会话继续由现有入口分配。

PA 收到 accepted 即持久化 sent，再尝试恢复等待队列；恢复失败照常产生连接错误反馈，sent 仅代表 BA 接收，不能代表执行完成。重连不重新投递该命令；新用户输入仍可触发已有恢复路径。任务完成继续由 SDK 历史投影及 requestId 判定。

## 验收与性能

- 8 → 1 / 多 → 多缩容、扩容、重复迁移：旧归属迁移，存活及外部归属保留。
- 迁移后同一会话 HTTP 与 Socket 判定一致，本进程旧缓存不再生效。
- 未声明容器拓扑的直连服务不执行迁移。
- PA resumeQueue 失败后命令仍 sent，重建 Engine 后原请求不重复发送；已有回执丢失测试验证 uncertain 重试复用原 requestId。
- 只在启动期查询 distinct loopback URL 并至多一次批量 UPDATE，在线程执行；正常请求的缓存命中路径无新增 IO、计算或等待。

发布验收：停止旧容器后用目标 worker 数重建；检查 startup session route reconciliation 日志、确认已无退役 loopback 归属，再用同一会话请求历史及订阅/投递。保留原 PreparedSend ID；确认 accepted 后 PA 显示已接收，模型失败不等于接收失败，不对队列进行重发。
