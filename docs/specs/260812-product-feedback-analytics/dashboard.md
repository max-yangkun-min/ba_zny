# 第一版产品反馈看板

## 范围

看板只统计内置 Web 显式上报的白名单事件，按 `surface=chat` 与
`surface=software_factory` 分组。`agent-react` 只提供厂商无关回调，不进入 Blade
Agent 的 PostHog 分母。未配置 PostHog 的离线部署不进入线上看板，但评分业务记录仍保存在
Server。

## 核心指标

| 指标 | 分子 | 分母 | 去重口径 |
|---|---|---|---|
| 运行完成率 | `chat_run_completed` 且 `status=completed` | `chat_run_started` | `chat_run_id` |
| follow-up 采纳率 | `followup_suggestion_adopted` | `followup_suggestions_shown` 中展示的建议数 `count` 之和 | 展示按 `session_id + assistant_entry_id`；采纳按再加 `suggestion_index` |
| 反馈参与率 | 至少一次 `result_feedback_submitted` | `result_feedback_shown` | `session_id + assistant_entry_id` |
| 结果满意率 | 每个结果最新一次 `result_feedback_submitted` 且 `helpful=true` | 每个结果最新一次 `result_feedback_submitted` | 按 `session_id + assistant_entry_id` 分组，以 `feedback_updated_at` 取最新值 |
| 成果打开率 | 至少打开过的唯一成果 | 实际展示过的唯一成果 | `session_id + assistant_entry_id + artifact_index`；打开同一成果只计一次 |
| 文件下载成功率 | `artifact_download_succeeded` | `artifact_download_started` | 事件次数 |

PostHog 中建立六张趋势/公式卡，默认最近 30 天、按日展示，并给每张卡增加 `surface`
breakdown。满意率用 HogQL（或等价查询）按结果键选择最大 `feedback_updated_at` 对应的
`helpful`，不能直接按事件次数平均；业务审计仍以 `result_feedback` 表为事实源。成果展示按
卡片实际可见逐项发送：折叠首屏三项，展开后补发其余项，因此分母不包含未展示成果。

## 软件工厂漏斗

建立以下顺序漏斗，按 `project_id`（草稿阶段无项目时按 `session_id`）关联：

1. `factory_entry_opened`
2. `factory_work_started`
3. `factory_project_saved`
4. `factory_project_opened`
5. `factory_preview_reachable`
6. `factory_preview_opened`

预览漏斗按 `project_id` 去重；没有项目 ID 的草稿按 `session_id` 去重。当前没有稳定 app
version，因此第一版不发送 `preview_version`，也不展示版本级预览率。`reachable` 表示页面
内 probe 确认当前登记 URL 可达，`opened` 表示预览组件实际展示；它们是项目级采用口径，
不是部署版本转换率。

第一版不展示“发布成功率”。当前正式发布按钮没有真实发布请求处理器，也没有可靠的 Blade OS
部署健康终态，因此不发送发布事件，避免把上传、预览可达或接口返回误算成正式发布成功。后续
只有在发布请求和 Blade OS healthy/running 终态能够用 `deployment_id` 稳定关联后，才增加发布漏斗。

## 数据边界检查

- 允许：内部关联 ID、surface、固定枚举、计数、运行状态和时长桶。
- 禁止：Prompt、回答、建议文本、文件名/路径/正文、完整 URL、姓名、邮箱和自由文本。
- PostHog 保持关闭 autocapture、自动 pageview、session recording；应用不调用 identify，person
  profile 使用 identified-only 模式。
- 埋点加载或 capture 失败必须静默降级，不能改变消息发送、建议采纳、评分保存、成果打开或下载。
