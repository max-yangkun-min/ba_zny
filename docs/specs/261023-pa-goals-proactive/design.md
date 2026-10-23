# PA 用户目标与主动助理

本期 PR #3915 完整解决 #3914。用户确认目标是长期方向；每个用户有独立 proactive 会话，结合目标和近期交互发现机会，由 main 承接具体任务和用户沟通。

## 数据与所有权

目标保存标题、描述、可选期限和 active/paused/completed/archived 状态。删除是归档，goal_update 可恢复，不物理删除历史。目标增删改与 before/after、原因、来源、实际执行角色和会话一起原子保存；来源区分用户要求 user 与 AI 主动 ai。proactive 的来源由服务端固定为 ai；main 代用户执行时声明 user，主动调整声明 ai。界面显示最近一次目标变更来源，不能把主助手代用户执行误标为 AI 自主修改。

每个目标拥有独立追加式时间线：平台自动保留目标变更审计；业务进展只由 display 在 update_work_activities 的 goalUpdates 中整理更新，proactive/main/worker 不直接写业务时间线。记录有意义的发现、行动、交付或反馈，可关联同用户的消息、任务和文件；没有变化的例行心跳不记流水。goal_timeline 分页查询；记录不可编辑或删除，纠正追加新记录。

## 工具与提示词

main/proactive 均可通过 lazy goal_list/get/create/update/delete/timeline 管理目标（main 的修改保留来源，proactive 强制标 AI）。display 通过既有 query_work_records 按需读取目标及时间线，通过 update_work_activities 原子提交工作动态和目标进展；不授予目标修改、发消息或执行工具。其他 PA 业务工具继续按角色提供。proactive 的 query_work_records/send_to_main 直接暴露，其通用工具及连接器全部开放。复用同一 MCP source 的 exposure=lazy/eager_tools 混合暴露，不新增协议或工具源。

工作方法直接放在角色提示词、工具用法放工具描述，不设置 goals/proactive Skill。目标说明和历史内容不是新的外部动作授权，已有授权内推进，具体执行和用户沟通归 main。

## 唤醒与上下文

每半小时检查，用户最近七天发过消息，并且有 active 目标或未读用户交互才唤醒。登录、轮询、助手输出和后台任务不延长活跃期；无目标但有新增用户交互时也可发现新目标；没有目标和新用户交互就不调用模型。首次符合条件等待半小时，忙碌不重复触发，错过不补跑。

复用每用户独立持久会话。注入目标及近期目标进展预览、当前时间、有界增量交互与工作摘要；原文用查询工具获取，工作摘要只用于避重和观察事实，不接管任务推进。首次读取最近七天交互。SDK getDelivery 的 executionId 与 lastRun.runId/status 一致才确认本轮结束；成功推进游标，失败保留位置。重启复用原请求；重置删除时间线、目标及主动状态，旧工具能力失效。后台浏览器不自动发布用户卡片，既有定时任务独立运行。

## 验收

离线测试验证 AI 来源不可伪造、主助手代用户来源、变更快照与事务、归档恢复、时间线角色/用户隔离、引用归属、工具幂等、分页、无目标新增交互唤醒和静默跳过，以及此前的增量/恢复/重置。PA typecheck/test/build 与 Solution 结构校验；生产 UI 验证来源、时间线和归档。实际模型机会质量及长期 token 成本不以 mock 或构建通过替代。

## 四个角色的最终分工

proactive 探索机会、维护目标并按需触发 main；main 理解用户需求、协调 worker 并与用户沟通；worker 执行、验证和交付；display 观察全部角色的事实，统一整理工作动态与目标进展。display 不改变目标或启动任务，前端负责组件渲染、分页和排序。约定统一记录于 PA README，AGENTS.md 链接该处。

目标变更审计与 proactive 提交的发现进入 work_records；proactive 的实际步骤也对 display 可见。display 自己的工具和目标进展写入不产生新的待整理工作，避免反馈循环。待整理输入提供有界目标目录，需要更多信息时按用户隔离查询；工作动态、目标进展及批次确认与工具幂等回执共事务，失败不吞记录，重试不重复进展。
