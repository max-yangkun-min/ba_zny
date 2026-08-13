# BA 产品效果度量需求

## 简介

BA 现阶段只关注两个主打功能：

1. **Chat**：用户通过对话完成工作并获得回答、文件或链接成果。
2. **软件工厂**：用户通过对话创建、修改并最终预览或发布应用。

第一版不建设复杂运营平台，只回答三个问题：

- 用户有没有用起来？
- BA 交付的结果是否有用？
- 每轮结束后生成的下一步 Prompt 建议是否被用户采纳？

本需求主要服务于可联网部署。埋点关闭、加载失败或上报失败时，不得影响 Chat、软件工厂及离线部署。

## 核心指标

### 1. Chat

| 指标 | 定义 |
|---|---|
| 有效任务数 | 至少持久化一条用户消息的会话数 |
| 运行完成率 | 正常完成的运行数 / 已开始运行数；started 与 completed 使用同一 `chat_run_id` |
| 成果打开率 | 被用户打开的本轮最终成果数 / 实际展示给用户的本轮最终成果数 |
| 反馈参与率 | 已提交评分数 / 已展示评分入口数 |
| 结果满意率 | “有帮助”的评分数 / 已提交评分数 |
| 下一步建议采纳率 | 被点击的建议数 / 实际展示的建议数 |

第一版直接用点击作为采纳的代理信号。用户点击后可以直接发送，也可以继续修改；两种情况都说明建议产生了帮助或启发。因好奇产生的误点击作为可接受噪声。

### 2. 软件工厂

| 指标 | 定义 |
|---|---|
| 开工率 | 开始软件工厂工作的工作数 / 打开软件工厂的工作数 |
| 项目保存率 | 首次保存为项目的工作数 / 已开始的软件工厂工作数 |
| 可运行成果率 | Server 探测为可访问的项目数 / 已保存项目数 |
| 预览打开率 | 用户实际打开应用预览的项目数 / Server 探测为可访问的项目数 |
| 发布成功率 | 第一版不统计；待正式发布请求和健康终态可稳定关联后增加 |
| 反馈参与率 | 软件工厂中已提交评分数 / 已展示评分入口数 |
| 结果满意率 | 软件工厂中“有帮助”的评分数 / 已提交评分数 |
| 下一步建议采纳率 | 定义与 Chat 相同，但按 `surface=software_factory` 单独统计 |

## 需求

### 需求 1：区分两个主打功能

**用户故事：** 作为产品负责人，我希望所有核心事件能区分 Chat 与软件工厂，以便分别判断两个产品入口的效果。

#### 验收标准

1. 当记录核心事件时，系统应携带 `surface=chat|software_factory`。
2. 当软件工厂复用聊天组件时，系统仍应将事件归到软件工厂，不应混入普通 Chat。
3. 当无法可靠判断入口时，系统应记录为 `unknown`，不得猜测为 Chat。

### 需求 2：度量下一步 Prompt 建议采纳率

**用户故事：** 作为产品负责人，我希望知道用户是否愿意点击系统生成的下一步建议，以便判断 follow-up 建议是否具有吸引力和启发性。

#### 验收标准

1. 当下一步建议在页面中实际展示时，系统应记录一次 `followup_suggestions_shown`，包含建议数量和对应的 `assistant_entry_id`。
2. 当用户点击某条建议时，系统应记录 `followup_suggestion_adopted`，包含建议序号，不默认上传建议全文。
3. 当点击把建议写入输入框时，系统应立即计为采纳，不等待用户发送。
4. 当用户点击后修改、清空或最终未发送时，第一版仍保留该次采纳记录。
5. 同一条建议在同一次展示中重复点击时，应只计算一次采纳，避免连点放大数据。
6. 流式接收与历史加载都可以产生一次有效展示；同一页面生命周期内的 React 重渲染、断线补数和投影重建不得重复上报。同一次展示中的重复点击只计一次采纳。
7. 内置 Web 的标准列表、Lite 列表和 `agent-react` SDK 应使用相同的采纳定义；第一版指标只覆盖内置 Web，SDK 只预留厂商无关回调，不纳入 BA 的 PostHog 分母。

### 需求 3：结果评分

**用户故事：** 作为用户，我希望在当前工作形成一个可评价的结果时快速反馈是否有帮助，以便产品持续改进。

#### 验收标准

1. 当 Agent 一轮正常停止时，系统不得仅凭 `chat:end completed` 或存在 `final_artifacts` 就展示评分；“运行结束”不等于“用户任务完成”。
2. 当本轮形成了适合用户判断的最新整体结果时，系统应在本轮 follow-up 结果区末尾展示轻量反馈入口：“目前的整体结果有帮助吗？”。
3. 评分评价的是截至当前的整体工作结果，不是单独评价某一个 artifact，也不是只评价最新生成的文件；当前及此前仍有效的成果共同构成用户判断的上下文。
4. 当 Agent 只是完成中间步骤、等待用户确认/补充、明确说明后续仍需继续，或当前结果不足以让用户判断任务效果时，系统不应展示评分。
5. `final_artifacts` 只能作为“有可看成果”的信号之一，不能单独作为评分资格；中间产物即使被列出，也不应自动触发评分。
6. 当用户继续提出修改或补充要求时，上一轮评分入口应失效；后续轮次形成新的可评价状态后，再针对更新后的整体工作结果展示评分。
7. 第一层反馈只提供“有帮助”和“没帮助”，不强制五星评分。
8. 当用户选择“没帮助”时，系统应允许选择一个主要原因：`没解决问题`、`内容不准确`、`内容不完整`、`需要大量修改`、`太慢`、`其他`。
9. 补充文字应为选填，第一版默认不要求用户填写。
10. 每个 `assistant_entry_id` 只保留一份当前评分；用户修改评分时应更新原记录，而不是增加两次有效评分。
11. 评分请求只提交 `session_id`、`assistant_entry_id`、`helpful` 和可选原因；`surface`、`project_id` 由服务端按会话推导并校验。
12. 查看历史会话时应只读取当前用户自己的评分；只有该会话当前最新的可评价轮次显示主动评分入口，旧轮次仅回显已经提交过的评分，不重新邀请评分。
13. 失败、中断、暂停等待输入或仍在运行的轮次不应展示结果评分；这些状态由运行事件单独统计。

### 需求 4：成果采用信号

**用户故事：** 作为产品负责人，我希望结合评分与真实操作判断结果是否被采用，以免只依赖主观评分。

#### 验收标准

1. 第一版“成果”只指 `post_chat_followup.final_artifacts` 中的本轮最终成果，不包含文件树中的普通浏览行为。
2. 当用户打开链接成果、沙盒预览或文件预览时，系统应记录 `artifact_opened`。
3. 当用户点击下载文件成果时，系统应记录 `artifact_download_started`；只有能确认响应成功的下载路径才额外记录 `artifact_download_succeeded`。
4. 事件应携带成果类型，但默认不得上传文件内容、完整对话、文件路径或 URL。
5. 软件工厂的应用预览拆成两类事件：Server 探测可访问，以及用户实际打开预览。
6. 若后续统计软件工厂发布成功，必须以 Blade OS 最终进入健康运行状态为准，不以点击发布按钮或上传成功代替；第一版不发送发布事件。

### 需求 5：联网可选与隐私边界

**用户故事：** 作为部署方，我希望联网埋点可配置且不影响主流程，以便同一产品同时支持联网和离线环境。

#### 验收标准

1. 当未配置埋点服务时，所有产品功能应正常工作。
2. 当埋点脚本加载失败、接口超时或上报失败时，Chat 与软件工厂不得报错或阻塞。
3. 默认事件不得包含完整 Prompt、完整回答、文件正文、URL、认证信息或自由文本反馈。
4. 第一版应关闭 PostHog 自动 pageview、autocapture 和永久 person profile，避免路由参数中的 Prompt、draft、token 或 backend URL 被自动上传。
5. 建议文本和用户补充反馈如需上传，必须作为后续单独决策；第一版默认不上报。
6. `user_id` 如需用于账号级去重，应使用服务端提供的稳定匿名标识；不得把姓名、邮箱作为分析身份。
7. 产品指标事件不应使用 Prometheus 高基数标签承载 `user_id`、`session_id` 或 `project_id`。
8. 联网部署可以使用现有可选 PostHog 接入；离线部署不要求提供同等的远程运营分析能力。

## 第一版事件清单

| 事件 | 主要属性 |
|---|---|
| `chat_run_started` | `surface`, `session_id`, `chat_run_id`, `project_id?` |
| `message_persisted` | `surface`, `session_id`, `chat_run_id`, `project_id?`, `source?` |
| `chat_run_completed` | `surface`, `session_id`, `chat_run_id`, `status`, `duration_bucket?` |
| `followup_suggestions_shown` | `surface`, `session_id`, `assistant_entry_id`, `count` |
| `final_artifacts_shown` | `surface`, `session_id`, `assistant_entry_id`, `artifact_index`, `artifact_kind` |
| `followup_suggestion_adopted` | `surface`, `session_id`, `assistant_entry_id`, `suggestion_index` |
| `result_feedback_shown` | `surface`, `session_id`, `assistant_entry_id`, `project_id?` |
| `result_feedback_submitted` | `surface`, `session_id`, `assistant_entry_id`, `helpful`, `reason?`, `feedback_updated_at`, `project_id?` |
| `artifact_opened` | `surface`, `session_id`, `assistant_entry_id`, `artifact_index`, `artifact_kind` |
| `artifact_download_started` | `surface`, `session_id`, `assistant_entry_id`, `artifact_index`, `artifact_kind=file` |
| `artifact_download_succeeded` | `surface`, `session_id`, `assistant_entry_id`, `artifact_index`, `artifact_kind=file` |
| `factory_preview_reachable` | `project_id`, `session_id?` |
| `factory_preview_opened` | `project_id`, `session_id?` |

## 第一版不做

- 不做通用埋点平台或完整管理后台。
- 不做员工使用排行榜。
- 不默认上传完整对话、Prompt 或文件内容。
- 不用单一综合分数替代各项原始指标。
- 不追踪建议点击后的发送、修改或放弃行为；第一版将点击直接视为采纳。
- 不要求离线部署向公网发送数据。
