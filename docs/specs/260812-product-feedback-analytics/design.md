# BA 产品效果度量设计

## 1. 方案摘要

第一版只建立一个小闭环：

```text
使用 Chat / 软件工厂
  → 获得结果
  → 打开成果或继续下一步
  → 评价“有帮助 / 没帮助”
  → 联网部署上报匿名产品事件
```

重点指标只有三组：

1. **结果效果**：完成、成果打开/下载、用户评分。
2. **follow-up 效果**：展示 → 点击，以点击作为建议采纳的代理信号。
3. **软件工厂交付效果**：开工 → 保存项目 → 成功预览 → 成功发布。

## 2. 现有源码基础

### 2.1 已有可选联网埋点

内置 Web 已经存在轻量抽象：

- `web/apps/web/src/agent/lib/analytics.ts`
- `web/apps/web/src/main.tsx`

`/api/config` 返回 `posthogKey` 后，前端才动态加载 PostHog；未配置或加载失败时不影响主流程。现有事件已有 `message_sent` 和一组 `factory_*` 事件，因此第一版应扩展这条通道，不另造第二套前端埋点框架。

### 2.2 follow-up 有三处 UI

下一步建议存在三处实现/渲染入口：

- 内置 Web 标准列表：`web/apps/web/src/agent/components/chat/PostChatFollowupBlock.tsx`
- 内置 Web Lite 列表：`web/apps/web/src/agent/components/chat/LiteMessageList.tsx`
- SDK：`web/packages/agent-react/src/components/PostChatFollowupBlock.tsx`

三处当前点击语义都不是发送：

- 内置 Web 调用 `addDraftAppend(..., true)`，只把建议放进输入框。
- SDK 调用外部 `onSuggestion`，同样不能证明已经发送。

第一版不追踪后续是否发送：点击即代表建议对用户产生帮助或启发，直接计为采纳。

### 2.3 follow-up 已有稳定关联键

`PostChatFollowup` 已包含：

- `assistant_entry_id`
- `suggestions`
- `final_artifacts`

第一版可用 `assistant_entry_id + suggestion_index` 标识建议，不需要上传建议全文，也不需要修改 Agent 生成协议。

### 2.4 Chat 与软件工厂复用会话 UI

软件工厂项目页复用聊天能力，因此埋点上下文不能仅靠组件路径判断。顶层布局应向聊天 UI 提供明确的：

```ts
surface: "chat" | "software_factory"
projectId?: string
```

不建议让 `PostChatFollowupBlock` 自己读取 URL 猜场景。

## 3. 关键设计

### 3.1 统一埋点上下文

在内置 Web 的聊天组件树中增加只读分析上下文，至少包含：

```ts
type ProductSurface = "chat" | "software_factory" | "unknown"

type ProductAnalyticsContext = {
  surface: ProductSurface
  projectId?: string
}
```

普通聊天入口传 `chat`；软件工厂项目/草稿会话传 `software_factory`。无法判断时传 `unknown`。

因为 `message_sent` 当前发生在 React 树之外的 `AgentSocket.send`，仅增加 React Context 不够。第一版应建立会话级 analytics context 注册表：顶层页面在会话进入/离开时登记 `session_id → surface/project_id`，Socket bridge、标准列表和 Lite 列表都从同一注册表读取。Server 在保存评分时仍按 `solution_id=app-dev` 与 `session → project` 关系重新推导，不能信任客户端。

SDK 侧只共享厂商无关的事件 callback 和采纳定义，不依赖内置 Web 的 PostHog adapter。第一版 BA 看板明确只统计内置 Web。

### 3.2 follow-up 建议采纳

#### 展示

当建议实际渲染为可见组件时上报：

```text
followup_suggestions_shown
```

流式生成和历史会话打开都可以形成一次有效展示。标准列表或 Lite 列表在可见后上报，并在当前页面生命周期内以 `session_id + assistant_entry_id` 去重，避免 React 重渲染、断线补数和投影重建重复统计。页面重新打开后再次展示，可以作为新的曝光。

#### 点击即采纳

用户点击建议时立即记录：

```text
followup_suggestion_adopted
```

事件包含 `assistant_entry_id` 和 `suggestion_index`，不上传建议全文。同一条建议在同一次展示中重复点击只计一次。

用户点击后可能直接发送、修改文本、清空或最终放弃。第一版不继续追踪这些行为，统一认为建议已经对用户产生帮助或启发。好奇误点击作为可接受噪声。

#### 指标公式

```text
建议采纳率 = unique_adopted_suggestions / shown_suggestion_count
```

### 3.3 结果评分

#### 当前代码语义

现有 `post_chat_followup` 是**本轮级**元数据：

- 每次可见用户请求以 `completed` 结束后都会尝试生成 follow-up。
- `final_artifacts` 的提示词明确要求只列“本轮真正交付”的成果，并明确排除未完成的东西和中间过程文件。
- follow-up 通过 `assistant_entry_id` 绑定当前 assistant turn。
- 前端 `latestPostChatFollowup()` 在新用户消息到达后立即返回 `null`；标准、Lite 和 SDK 也只渲染当前最新 follow-up。
- 历史投影虽然会读取 annotation，但只会把它附着到当时最新的 assistant 消息；后续轮次出现后，旧 follow-up 不会成为当前结果区。

因此，当前代码不会把 artifacts 1、2、3 累计成一个“整个任务成果集”。如果第一轮列出 artifacts 1、2，用户要求继续后第二轮列出 artifact 3，那么当前 UI 只把第二轮 follow-up 当成最新结果。若评分直接放在 follow-up 后面，它评价的也是第二轮当前结果，而不是自动评价 artifacts 1、2、3 的全集。

#### 产品语义

这个行为对下一步建议是合理的，但对评分不能直接照搬“每轮都问”。Agent 一轮停止只表示运行边界，不表示用户任务边界；长任务可能只是完成了一部分，或者正在等待用户确认。

第一版将评分定义为：

> 对截至当前、已经足以让用户判断效果的**整体工作结果**进行评价，而不是给单个 artifact 或仅给最新文件打分。

评分入口仍放在最新 follow-up 结果区末尾，因为这里同时呈现本轮小结、成果和下一步建议，用户上下文最完整。但需要增加独立的 `feedback_eligible` 判定，不能写成 `final_artifacts.length > 0` 或 `chat:end completed`。

第一版交互：

```text
目前的整体结果有帮助吗？  [有帮助] [没帮助]
```

选择“没帮助”后再展开单选原因。避免一开始要求五星和文字，降低反馈成本。

#### 评分资格

建议在 follow-up 元数据中增加显式字段，而不是让前端从 artifacts 猜测：

```ts
feedback_eligible: boolean
feedback_scope: "latest_result"
```

`feedback_eligible` 可由现有 follow-up 元模型结合完整会话、assistant 最终回答和 PLAN 状态判断：

- **true**：本轮已经形成用户可以判断好坏的交付状态；可以是任务完整完成，也可以是用户明确要求的阶段性交付完成。
- **false**：仅完成中间步骤、仍有明确未完成步骤、等待用户决定/补充、暂停或失败。

不要把它改造成后端固定工作流。它是对当前上下文的结果分类，与现有 recaption/suggestions/artifacts 一样由 follow-up 元模型产出；平台只确定性保证状态为 completed、当前轮未过期、字段持久化和 UI 展示一致。若元模型判断不稳，第一版宁可少问，不要每停一次都打扰用户。

对于存在 `PLAN.yaml` 的长任务，可以把最新 plan step 状态提供给 follow-up 元模型作为辅助信号：仍有 `pending/running` 时默认倾向 `false`，但用户明确要求“先给我第一阶段结果”时仍可为 `true`。没有 PLAN 时根据对话和最终回答判断。

当新用户消息到达时，旧主动评分入口随 latest follow-up 一起失效。历史中已经提交过的评分仍可回显，但不对旧轮次重新发起邀请。这样用户要求修改后，新评分自然评价更新后的整体工作状态：artifact 3 是本轮新增成果，但 artifacts 1、2 若仍有效，也属于用户评价当前整体结果时的上下文。平台不需要把它们重新复制进最新 follow-up 卡片，评分语义上仍不是 artifact 3 的单项评分。

#### 持久化

评分不能只存在 PostHog。为了满足历史回显、修改评分和去重，需要服务端持久化一份业务记录，建议新增独立反馈表，而不是改写会话事件历史。服务端必须校验 assistant entry 属于该会话、状态已完成且对应 follow-up 标记为 `feedback_eligible`，并自行派生 `surface/project_id`：

```text
result_feedback
- user_id
- session_id
- assistant_entry_id
- surface
- project_id nullable
- helpful boolean
- reason nullable
- comment nullable
- created_at
- updated_at

unique(user_id, session_id, assistant_entry_id)
```

API 建议：

```text
PUT /api/sessions/{session_id}/turns/{assistant_entry_id}/feedback
GET /api/sessions/{session_id}/feedback
```

GET 只返回当前用户自己的评分。写入权限第一版与会话写权限一致：owner 可写，共享只读 viewer 不可写；若以后允许项目成员独立评分，再单独放宽。数据库迁移需同时覆盖 PostgreSQL/SQLite 的现有约定，并在会话删除链路中级联清理。前端通过现有 `BladeClient` 调用，不能使用原生 `fetch`。

`feedback_eligible` 必须作为 `post_chat_followup` annotation 的一部分同时进入流式事件与历史投影，继续满足两条通道渲染一致。

成功持久化后，再上报 `result_feedback_submitted` 产品事件。这样运营统计失败不影响评分业务记录，PostHog 也不是唯一事实来源。

### 3.4 成果采用

第一版成果分母只取实际展示的 `post_chat_followup.final_artifacts`，不统计文件树中的普通浏览。记录：

- 成果卡实际可见：`final_artifacts_shown`
- 外部链接或沙盒网站被打开：`artifact_opened`
- 文件预览被打开：`artifact_opened`
- `<a download>` 等无法确认响应的路径：`artifact_download_started`
- 经 `BladeClient` 收到成功响应的路径：额外记录 `artifact_download_succeeded`

属性只记录 `artifact_kind`、成果在该 follow-up 中的 `artifact_index` 和关联 ID；链接不上传完整 URL，文件不上传路径和文件名。标准列表、Lite 列表和 SDK 成果卡的行为语义需要同步检查，但 BA 看板只统计内置 Web。折叠列表首屏只记录前三项，用户展开后再逐项补记其余成果；打开事件按同一成果索引去重。

### 3.5 软件工厂漏斗

现有 `factory_*` 多数只有类型声明，不能假设已有完整漏斗。第一版要逐入口补齐：首页打开、首页直接发送、模板、文件夹/Git/ZIP 导入、草稿恢复、项目深链、草稿首次保存为项目。

预览拆成两个口径：

- `factory_preview_reachable`：当前预览面板的 probe 确认已登记 URL 可访问。
- `factory_preview_opened`：用户实际打开或切到预览。

当前没有稳定的应用版本 ID，第一版不发送也不伪造 `preview_version`，不计算版本级预览率。两个事件只携带 `project_id/session_id`；看板在选定时间范围内按项目（草稿按会话）去重，衡量“有可达预览的项目中，有多少实际展示过预览”。页面生命周期内可使用 URL 参与本地去重，但 URL 不进入事件属性。

第一版不接入正式发布事件。当前正式发布入口没有真实请求处理器，也没有可靠的 Blade OS 健康终态；上传、预览可达或接口返回都不能替代发布成功。待发布请求和健康终态能够用 `deployment_id` 稳定关联后，再增加发布漏斗。软件工厂中的 Chat 评分、follow-up 和成果事件统一带 `surface=software_factory` 与可用的 `project_id`。

## 4. 数据边界

第一版默认允许上传：

- 内部关联 ID：`session_id`、`assistant_entry_id`、`project_id`、`chat_run_id`
- 场景：`surface`
- 枚举值：评分、原因、成果类型、建议序号
- 计数和状态
- 如需账号级去重，由 Server 提供稳定匿名用户标识，不使用姓名或邮箱

第一版默认不上传：

- 完整用户 Prompt
- 完整模型回答
- follow-up 建议文本
- 文件正文、文件路径、文件名
- 完整 URL 及查询参数
- 用户填写的自由文本反馈（除非后续明确决定）

PostHog 必须关闭 session recording、自动 pageview、autocapture 和永久 person profile；事件只由显式 `trackEvent` 发送。否则带 Prompt、draft、token 或 backend URL 的路由可能被自动采集，违反本方案的隐私边界。

## 5. 失败与离线行为

- 未配置 PostHog：`trackEvent` 保持 no-op。
- 动态脚本加载失败：不提示用户，不阻塞页面。
- `trackEvent` 内部必须 `try/catch` 隔离 `capture` 异常，不能影响点击、发送或下载。
- 评分 API 失败：应保留用户选择并提示“反馈暂未保存，可重试”，不能伪装成功。
- 离线计划部署：不要求配置 PostHog；评分业务数据可以保存在本地 Server。

## 6. 事件落点与去重

| 事件 | 真实触发点 | 上下文来源 | 成功条件 | 去重键 |
|---|---|---|---|---|
| `chat_run_started` | 实时 `chat:start` | session analytics registry + payload `chat_run_id` | 服务端已开始运行 | `chat_run_id` |
| `message_persisted` | 实时 `user:message`/历史确认 | registry + Server session/project | 用户消息已写历史 | `entry_id` |
| `chat_run_completed` | 唯一终态 `chat:end` | registry + `chat_run_id` | completed/failed/interrupted 等终态 | `chat_run_id` |
| `followup_suggestions_shown` | follow-up 建议组件实际可见 | registry | 至少一条建议实际可见 | 当前页面内 `session_id + assistant_entry_id` |
| `followup_suggestion_adopted` | 用户点击建议 | analytics context | 建议点击已触发 | `session_id + assistant_entry_id + suggestion_index` |
| `result_feedback_shown` | 最新 eligible 评分入口实际可见 | Server 派生关联字段 | 评分控件实际可见 | 当前页面内 `session_id + assistant_entry_id` |
| `result_feedback_submitted` | eligible 最新结果的评分 API 成功 | Server 派生 | 校验 eligible 后 upsert 成功；每次修改都发送当前值与 `feedback_updated_at` | 取每个 `session_id + assistant_entry_id` 的最新值 |
| `factory_preview_reachable` | 当前面板 probe 确认可达 | session→project | 当前登记 URL 的 probe reachable | 页面内 `session_id + URL`；看板按项目/会话去重 |

若现有事件缺 `chat_run_id`，实施时先补领域事件，避免在多个 raw/typed `chat:end` 上重复上报。建议采纳不需要修改消息发送协议。

## 7. 覆盖面检查

实施前后必须同时检查：

1. 内置 Web 标准列表、Lite 列表与 `agent-react` 三处 follow-up/成果 UI。
2. 普通 Chat、分享/Embed 只读页、软件工厂项目页、草稿页，以及软件工厂首页/模板/文件夹/Git/ZIP 入口。
3. 流式生成、REST 历史加载、页面重载。
4. 建议点击：标准列表、Lite 列表、重复点击去重、只读状态，以及点击后输入框仍正常写入。
5. 成果类型：普通文件、可预览文件、外部链接、沙盒本地网站。
6. 评分资格：完整任务完成、阶段性交付完成、中间步骤、等待确认、存在 pending/running PLAN、用户继续修改后旧入口失效。
7. 评分权限：owner、共享只读用户、软件工厂项目成员。
8. PostHog 未配置、脚本加载失败、capture 异常。

## 8. 建议实施顺序

1. 先收紧 PostHog 隐私配置并隔离 `trackEvent` 异常。
2. 补齐事件定义、`chat_run_id` 和会话级 `surface/project_id` 注册表。
3. 在标准/Lite follow-up 组件中实现展示与点击采纳统计，并做好页面内去重。
4. 扩展 follow-up 元数据与提示，产出 `feedback_eligible`，并验证流式/历史一致性。
5. 实现评分持久化 API、迁移、删除清理、权限和历史回显。
6. 只在最新 eligible follow-up 结果区接入评分 UI，并同步检查三处聊天 UI。
7. 接入成果展示、打开和下载 started/succeeded 事件。
8. 枚举并补齐软件工厂真实入口、预览可达/打开事件；未来正式发布请求和健康终态可靠时再接发布漏斗。
9. 建立最小 PostHog 看板，只展示本文核心指标。
