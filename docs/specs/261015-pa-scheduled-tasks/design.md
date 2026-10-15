# PA 定时任务与 BA 调度退出

基线：`e4b401029`。承接 #3535 / #3610，用户确认定时任务是 PA 业务，BA 原功能无人使用，直接删除，不做旧数据迁移或兼容入口。依赖保持 PA → BA。

## 约定

1. PA 拥有 cron、标题、检查脚本、唤醒说明、工作目录、用户归属、有效期、启停与执行记录。五段 cron＋时区，最密半小时，创建七天到期；编辑／恢复不续期，明确续开才延长七天。没有有效执行机会则拒绝创建。
2. 每次先通过 SDK 调用 BA 用户沙盒脚本接口，0 只记录；非零、超时、无法启动均创建既有 PA worker，沿用原 RPC 会话注册、发送幂等与用户时间线。文字和附件通过 send_user_message 发布。
3. 上次未结束不跳过新触发；同一计划时刻只领取一次。停止／删除／到期只停止未来触发，已创建 worker 继续。单次工作由执行说明要求 worker 完成后调用 PA 停止定时工具，不造严格一次性状态机。
4. BA 提供用户鉴权的 `POST /api/sandbox/execute` 与 `BladeClient.sandbox.execute`，输入 script/cwd/timeout，身份来自 token，不能指定他人用户；始终在 BSS 用户沙盒运行。复用 Go execution BSS adapter，传输前限制输出、继续排空并保留原退出码；默认／最大超时 120 秒，保留输出 100 KiB。接口不调用模型，不依赖 PA。
5. PA 管理工具在现有应用 RPC 内提供，主角色管理全量任务，worker 可以停止当前定时安排。角色工具暴露与鉴权保持现有会话级方式。任务详情和结果归属不靠模型填写 owner。
6. PA 工作台展示标题、安排、状态和记录，正文和原始输出折叠，创建／编辑通过主助手。记录分页摘要、单次详情按需读取。PA 重置清除本用户的定时安排和历史，既有重置逻辑撤销 worker 回调；不向新助手补发旧结果。
7. 删除 BA ScheduledTaskStore／SchedulerService／routes、platform:schedule、scheduled_tasks Solution、执行 Context、会话专属分类、Web 工作台与 SDK 专属字段。数据库新增退役迁移删除无人使用的定时表；保留历史 Alembic 文件保证迁移链完整。不改其他后台业务的 runner 结算与普通沙盒会话超时回收。

## 实现

- BA：execution 增加可复用的受限脚本执行函数；Go HTTP handler 根据当前用户解析 BSS storage ID；SDK 新 sandbox resource。API 的任意代码执行边界由 token 用户隔离和 BSS 保证，不接受宿主机或 daemon 目标。
- PA：增加 schedules/schedule_runs 表和领域模块，cron-parser 迭代实际时刻校验；tick 原子领取并创建记录，异步执行不串行等待脚本，调用现有 delegation 创建 task/conversation。run 保存 worker task_id，状态读取现有 task，不复制运行状态机。
- 一次触发的脚本状态、输出和当前 schedule ID 通过 PA 已有结构化附加上下文能力传给 worker；无人值守指引进入角色提示／上下文，业务方法放 Solution Skill。普通 assistant 输出仍不进入用户时间线。
- 同一个 PR 按通用执行 API、PA 定时交付、BA 旧功能退出组织聚焦 commit。#3624 的 Webhook 监听另行开发，不合并其过滤脚本语言、事件采样或唤醒策略。

## 验收

| 场景 | 结果 |
| --- | --- |
| 两用户脚本与定时 CRUD | 用户身份不可伪造，不跨用户读取或停止 |
| 脚本 0／非零／超时／启动失败 | 静默或真实创建 PA worker，记录真实状态 |
| 真实 PA worker 发布文字及沙盒附件 | 同一用户时间线可见，普通 BA 输出不可见 |
| 半小时／七天／时区／续开／重叠 | 约定成立，停止不打断既有执行 |
| 大量输出与大历史 | BSS 传输有界，列表摘要、详情可读 |
| BA 老 API／lazy／Solution／页面 | 全部退出，其他后台结算和回收仍可运行 |
| 手机与桌面 PA 页面 | 标题可读、脚本折叠、记录和操作可用 |

不发布、不部署；不扩展 RPC 用户级 provider，不做通知平台，不验收重启／维护／停机补跑，不迁移旧 BA 定时数据。真实模型／BSS 环境缺口须单独报告，不以 mock 声称真实闭环通过。
