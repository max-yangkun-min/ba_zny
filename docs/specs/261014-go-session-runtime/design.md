# 会话执行链路收敛设计

关联 #2789、#2201；多个实现 commit，一个非 draft PR。沿用现有共享数据库、workspace 与 Redis 部署边界。

## 所有权

普通会话没有 Python 业务 owner。Go 负责输入接收、队列事务、请求对账、运行控制、调度、回执消费及维护驱动；现有 runner 消费组、租约、历史锁和执行接管保持原样。Python 保留产品业务、Context 原子来源和平台工具，不再以创建进程决定普通会话能否工作。

HTTP 与 Socket 的真实用户权限仍独立核对，JSON 中的 user_id 不授予权限。Socket 保留已验证的握手身份，业务操作检查会话权限后复查 license，不额外引入 JWT 到期或 SDK 版本校验。

## 输入与队列

`host/chatqueue` 复用现有 `session_message_queues`、`queued_chat_messages`、`prepared_chat_requests`，不新增 schema、队列或业务租约。PG 使用与 Python 一致的会话 advisory lock，再锁队列头；SQLite 使用立即写事务。版本检查、条目转换与 revision 在同一事务内，广播在提交后。

所有可启动输入的 Go 入口先登记已验证连接的 origin；所有入队入口共享 `queueBusiness.enqueue` 的持久事实与渠道 Context 登记，不能把这两步只放在 idle 准备分支。

Go 直接处理 `chat:append`、queue list/request/update/reorder/cancel/resume/deliver 和普通 send/stop/compact。PreparedSend options 按现有公开 schema 校验；Python 生成的契约样本覆盖 Unicode、nullable 与数值精度。请求 ID 对应的正文和参数不可被重试替换，内部 options 不外发。

调度器等待既有 activate 信号，监听 Redis 唤醒并每 5 秒扫描持久事实，最多并行处理 8 个会话。通知不承载队列事实。领取后的 execution_id 和 queue item ID 在未知结果、进程重启及重投时保持不变；最终防重仍由 runner 历史和租约负责。已存在 claimed 条目时，数据库阻止第二个调度器领取下一条。本地成功发送记录只是减少重复查询的优化。

明确拒绝精确回退并暂停；网络/5xx 属于未知结果，保留 attempt 并先对账历史。迟到回执优先于补偿。立即补充使用 versioned delivering，发布命令与既有回执共享条目 ID；断连不撤销有上限的投递单元。已保存渠道 Context/PreparedSend 的输入不静默降级成无 Context 的补充。

busy/paused 的 raw 纯文本入队也复用 PreparedSend 参数校验；无效枚举、类型或范围不得被丢掉后按默认配置入队。rich/非独立输入不进入这条正文队列。

普通 raw send 保留富输入、what-if、显式/纯文本答复与手动整理语义。准备在有序入口登记，等待在独立 Go 单元执行，因此同一 Socket 上的 stop 可取消慢准备。回答写入历史后若 Redis 发布失败，重试必须复用 answer ledger 返回的原 run ID。准备单元以自身身份登记，实际 run ID 在 ledger 确定后更新，停止和清理都引用这个实际 ID；不把候选新 ID 当作旧回答拒绝，也不增加业务租约。

带 run ID 的停止只停止该 run；无目标停止持久暂停队列并寻址准备中、claimed、active 和 maintenance run。REST stop 复用同一实现。

## Python 短能力与查询拓扑

`prepare-chat-input` / `prepare-queue-input` 只做授权后的产品业务准备：runtime 状态、HOME、模型、应用 CLI/Context 和消息参数。它们不领取输入、不发布 Redis、不建立 observer。Go 发布前加密临时环境和 Registry PAT；密钥不进入历史或明文运行记录。

Go 从现有 worker 数与端口计算查询池，不新增成员注册系统。查询轮转，只有 TCP 连接未建立时才尝试下一个地址；已经发送的 HTTP 请求不因响应失败而换 worker 重放。二进制上传保持流式，不缓存或重读请求体。

独立 runner 使用原有 `plugin-gateway-url` 访问 Go 私有内部入口，由 Go 分配 Python 查询。原 `server-url` 启动参数继续被解析，避免升级镜像时既有启动命令失效，但不再决定某个 Python worker。没有新增部署环境变量或公开 API。私有 `/internal/` 代理要求服务鉴权；公开入口仍阻断 internal 路径。Go plugin/platform API 不进入 Python 池。

Python 数据库/文件操作在线程执行。预览 origin 从进程 dict 改为 server-private 原子文件，跨 worker 读取最新观测；Python Socket 写入在线程中完成；Go 的发送/整理、append/deliver/resume 入口在准备或入队前直接原子刷新同一文件，Python 准备不再重复写入。渠道 Context 使用既有 lifecycle 与 per-context 文件锁；事务提交后才获取文件锁做精确清理，避免反向锁序。

后台命令直接在既有 `bg_logs/<task>/meta.json` 保存非敏感应用资源 ID，先落盘再启动；Context 清理/CLI 更新在线程中读取这些任务引用，不靠 Python observer 或进程缓存。任务产生正常/合成完成结果后不再保留引用，复用既有任务清理；环境中实际 PATH 决定 CLI generation，环境值和凭据不落入 metadata。

应用 Context 准备以 Go 已读取的 `admission_log_seq` 为批次：文件锁覆盖批次标记、快照保存和清理。相同准入点并发准备的快照全部保留（包括无 Context 的竞争输入），后续 idle 准入点才清理旧批次，仍保留后台任务引用；迟到的旧批次拒绝覆盖新批次。锁和快照 IO 全部在线程中完成，不持有到网络/模型执行，也不新增准入租约。

raw 准入拒绝只回送原始 Socket：网关把自身生成的连接 ID 放进内部 run envelope，runner 的拒绝事实携带它，consumer 通过既有有序 relay 定向发回；不从用户 payload 读取目标、不向整个会话发 system:error。断线后的可靠 raw 通知恢复仍由 #3606 跟踪。

runner 查询通过既有 `/api/internal/runner/python/internal/...` 服务鉴权入口，由 Go 解前缀后代理 Python 池。该入口同时接在生产单 Go 监听器和开发独立私有监听器上，沿用 loopback + service-key 边界；公网 `/internal/` 阻断保持，部署不新增端口、参数或环境变量。

## 生命周期与保留能力

事件消费、tick、finalizer 及普通队列调度由 Go 服务生命周期驱动，Python HTTP 请求结束或 worker 退出不会取消这些任务。Go 关闭时取消并等待退出。raw run admission 拒绝由持久历史消费者发出原请求 ID 的错误通知，替代 Python observer；队列仍通过自己的持久回执结算。

真实电脑连接和回放任务仍使用现有 Python daemon capability worker，它的稳定端口来自既有拓扑，不来自会话创建地址。Socket attach、HTTP 转发和 maintenance/daemon 内部回调统一走这个能力。普通 sandbox/daemon runner 会话不走该亲和分支。Python 队列扫描只处理 native/replay，不能与 Go 竞争普通输入。此项保持原运行/取消能力，不增加 native 崩溃后自动续跑承诺。

Python 显式业务 waiter（如任务板）和记忆索引保留原能力与 SQL/CAS 结算。全局启动恢复、搜索 reconciliation/ready 标记由既有 daemon 角色执行，避免所有 HTTP worker 重复准备共享资源；各 worker 的正常响应式索引保留。

## 固定归属退出

删除创建 bind、缓存、启动重绑/中断以及 HTTP、Socket、队列恢复、搜索、maintenance、任务板恢复对 `session_service_routes` 的消费。旧表和旧行保留，不删会话 ID、历史、任务或用户文件；旧地址不会被当作业务目的地。

Socket 业务连接仍承载非执行类订阅。握手遇到尚未建立连接的退役端口时选择其它已配置 worker；heartbeat 确认端口不可达后关闭旧连接，客户端按既有重连机制重新订阅。该连接变化不停止 runner。

## 验证及范围

领域/故障矩阵覆盖幂等冲突、并发领取、未知结果、迟到回执、暂停、取消及旧补偿；SQLite 与真实 PostgreSQL 分开验证。独立进程用例启动 8 个 Python FastAPI/BusinessSocket worker，与实际 Go gateway、队列、runner loop、consumer、history 和 Redis 协作，退役/重建进程后继续订阅、发送和请求对账。外部模型、工具和 runtime provisioning 用本地 provider，不能表述为生产 preview-app 已发布验收。

公开 SDK 的回放/停止/历史/答复通过真实进程链路验证。内置 Web、扩展、嵌入 SDK、PA 继续消费相同 agent-client 公开协议，不增客户端专用分支；产品浏览器及 preview-app 实际发布验收要另列证据，不用单测替代。

本 PR 不迁移全部 Python 产品 CRUD、记忆/tokenizer 或构建链，不改任意多机文件系统/锁语义，不部署或发版，不解决模型欠费。#2789 真实部署验收未完成前保持打开，#2201 始终只关联。
