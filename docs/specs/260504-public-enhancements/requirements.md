# 公网部署增强：WebFetch + 分享链接 + PostHog

## 简介

本项目的主要部署形态是断网内部局域网；同时在公网维护一个用于功能展示的副本。
本次需求只服务公网副本，给 agent 增加联网正文抓取能力（Jina Reader），允许把会话生成只读分享链接对外展示，并接入 PostHog 收集前端用户行为。

所有新功能必须遵守"默认关闭"约定：未配置对应环境变量时，工具不注册、路由不响应、SDK 不加载。内网版本拿同一份代码 + 空 `.env` 即保持纯净离线形态。

## 关键决策

- **D-01 工具职责拆分**：`WebSearch` 继续由 Brave 提供，新增 `WebFetch` 由 Jina Reader 提供；删除现有 `SearchToolProvider` 中基于 Brave summarizer 的 `WebFetch` 实现（与 `WebSearch` 重叠且效果差）。
- **D-02 WebFetch 启用条件**：仅当 `JINA_API_KEY` 非空时注册 `WebFetch`，避免无 key 用户打爆 Jina 免费配额。
- **D-03 分享链接内容范围**：分享链接只暴露 `TurnProjection` 列表（消息 + 工具调用可视化），不含 workspace 文件。
- **D-04 分享链接持久化**：在 SQLite 新增 `session_shares` 表存储 `token → session_id + created_at + expires_at + revoked`，支持撤销，不使用无状态 JWT。
- **D-05 分享路由不走鉴权**：`GET /api/share/<token>` 必须绕过 auth 中间件，仅允许公网访客读取该 token 对应 session 的 projections。
- **D-06 分享功能开关**：`BLADE_PUBLIC_SHARING=true` 才在前端显示"生成分享链接"按钮、才注册分享后端路由。
- **D-07 前端只读视图复用**：`/share/<token>` 路由复用现有 `ChatView` 的 `isViewer` 模式（已支持隐藏输入框、显示只读 banner），不新增组件状态分支。
- **D-08 PostHog 仅前端**：后端事件已由 Langfuse 覆盖，PostHog 只在前端打点，避免重复采集。
- **D-09 PostHog 启用条件**：仅当 `/api/config` 返回非空 `posthogKey` 时，前端才动态加载 `posthog-js`，未配置时不发任何网络请求。
- **D-10 PostHog 默认采集策略**：关闭 session replay；`person_profiles: 'always'` 让匿名访客的事件也被服务端接受；仅打 pageview + 三个自定义事件（`message_sent` / `skill_invoked` / `session_shared`）。
- **D-11 配置暴露通道**：PostHog 配置走现有 `RuntimeConfig` (`/api/config`)，不开新端点。
- **D-12 命名约定**：环境变量统一前缀 `JINA_API_KEY` / `BLADE_PUBLIC_SHARING` / `POSTHOG_KEY` / `POSTHOG_HOST`，与现有 `BRAVE_SEARCH_API_KEY` 等风格一致。

## 需求

### 需求 1 - WebFetch (Jina Reader)

**用户故事：** 作为 agent，我想要根据 URL 抓取网页正文，以便回答需要阅读完整文档的问题。

#### 验收标准

1. 当 `JINA_API_KEY` 非空时，`ToolRegistry` 应该注册 `WebFetch` 工具。
2. 当 `JINA_API_KEY` 为空时，`WebFetch` 工具不应被注册，且不发起任何 Jina 相关网络请求。
3. `WebFetch` 接收 `url`（必填）和可选 `prompt`（用于内容裁剪），调用 `https://r.jina.ai/<url>` 端点，返回 markdown 正文。
4. Jina 调用失败时应返回 `_json_error` 包装的错误，与 `SearchToolProvider` 保持一致。
5. `SearchToolProvider` 不再注册 `WebFetch` 工具，原 summarizer 相关代码应被移除。

### 需求 2 - 只读分享链接

**用户故事：** 作为公网展示版的运营人员，我想要把一个会话生成只读链接发给访客，以便不暴露登录态地展示 agent 的执行轨迹。

#### 验收标准

1. 当 `BLADE_PUBLIC_SHARING=true` 时，前端会话详情页应显示"生成分享链接"按钮，后端应注册 `POST /api/sessions/<id>/share` 与 `DELETE /api/sessions/<id>/share/<token>` 路由。
2. 当 `BLADE_PUBLIC_SHARING` 未设置或为 false 时，前端按钮隐藏，后端路由不注册。
3. 创建分享时应在 `session_shares` 表写入新记录，并返回 `token` 和形如 `/share/<token>` 的访客 URL。
4. `GET /api/share/<token>` 应不走 auth 中间件，根据 token 反查 session_id 后返回 `TurnProjection` 列表。
5. 已撤销 (`revoked=1`) 或已过期 (`expires_at < now`) 的 token 应返回 410 Gone。
6. 前端访问 `/share/<token>` 时应渲染只读的 `ChatView`（`isViewer=true`），隐藏 `ChatInput`，不订阅 socket，不发送任何写请求。

### 需求 3 - PostHog 前端打点

**用户故事：** 作为产品负责人，我想要观察公网展示版用户的关键路径，以便判断哪些场景吸引人、哪些功能被忽略。

#### 验收标准

1. 当 `POSTHOG_KEY` 非空时，`/api/config` 应在 `RuntimeConfig` 返回 `posthogKey` 与 `posthogHost`。
2. 当 `posthogKey` 字段非空时，`main.tsx` 应动态导入 `posthog-js` 并初始化（`mask_all_text: true`、关闭 session replay）。
3. 当 `posthogKey` 为空时，`posthog-js` 不应被加载，浏览器 network 面板不应出现 PostHog 请求。
4. 用户发送一条消息时，应打 `message_sent` 事件，含 `session_id`、`skill_id`（若有）。
5. 用户调用一个技能时，应打 `skill_invoked` 事件，含 `skill_id`、`session_id`。
6. 用户生成分享链接时，应打 `session_shared` 事件，含 `session_id`。
