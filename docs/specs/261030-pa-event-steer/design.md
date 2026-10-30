# 主助手事件输入直接 steer

关联：#4133；Related to #4132。

## 问题与决定

preview-app 的 robot_002 在 BA 已结束后，PA 长期持有的 SDK 仍显示 running，日志游标停在 10200。事件推送因 PA 的空闲判断一直留在 pending。最初订阅停滞的原因尚未确认。

按用户 2026-10-30 的明确决定，主助手 instruction（包括事件推送）与 user 使用同一可靠 steer 通道，queueWhenRunning=false。PA 只负责持久化、请求幂等、交付与来源关联；BA 决定真实输入准入与消费时机。本决定取代此前事件必须等主助手空闲的 PA 策略，不改 worker/result 回执与原生答案契约。

## 行为边界

- 主助手 user/instruction 在 SDK 显示运行、等待回答或压缩时仍可交付，不在 PA 等待缓存状态恢复。BA 原有压缩和等待准入不变；交付 accepted 不等于 runner 已消费。
- 用户优先、原生答案其次、instruction 再次、内部结果回执最后；旧结果回执不阻塞新的事件输入。事件不会走用户输入的 stop 等待恢复路径，不把推送当作原生答案。
- SDK 已冻结的请求原样重试，复用 requestId 与参数；不另造兼容迁移，不自动重发线上命令。
- 当前运行/等待/压缩使用既有冻结配置，后续空闲检查继续同步配置。新的主助手仍需正常初始化配置。
- 活动仍按每条 command/request/execution 关联；同轮 steer 的来源按现有账本处理，不从最近活动猜测。

## 验证与非目标

回归覆盖过期 running、waiting_for_input、activeCompaction、compactionPending 下的 instruction 交付，旧 result 不阻塞，未知接收后原请求重试。并执行用户 steer、原生答案、配置、活动账本、推送与 worker 相关现有回归。

不修改共享 SDK/BA 协议，不修订阅停滞的原始原因，不新增 TTL、轮询、环境变量，不发版部署或补发现场事件。本 PR 为 PA 投递策略修复；未将模拟可靠发送入口验收宣称为真实 runner 端到端通过，整条链路验收仍由 #4132 跟踪。
