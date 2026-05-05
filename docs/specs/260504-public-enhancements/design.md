# 设计文档：公网部署增强

## 架构概览

三个独立功能共用一份 PR。每个功能都遵循"环境变量未配置 → 完全未激活"的现有约定：

```
WebFetch  : JINA_API_KEY 非空 → 注册 ToolProvider
分享链接   : BLADE_PUBLIC_SHARING=true → 注册路由 + 显示按钮
PostHog   : POSTHOG_KEY 非空 → 暴露给前端 + 前端动态加载 SDK
```

参考现有模式：
- WebFetch 注册逻辑参考 `engine.py` 中 `BRAVE_SEARCH_API_KEY` 的条件注册（`engine.py:770-777`）
- 前端配置注入参考 `RuntimeConfig` (`config.py:15-21`) + `main.tsx` 中 Sentry 的条件初始化模式
- SQLite schema 演进参考 `_ensure_schema` + `_ensure_column` (`index.py:94-128`)
- 路由 auth 跳过参考已有 `get_current_user_id_with_query_token`，但分享路由更简单：直接不加 `Depends`

## 一、WebFetch (Jina Reader)

### 文件清单

- 改：`host/src/blade_agent/host/tool_host/search.py` — 删除 `WebFetch` ToolSpec、相关分支、`_BRAVE_SUMMARIZER_SEARCH_PATH`、summarizer 调用逻辑、`_extract_summary*` 等辅助函数。`SearchToolProvider` 只保留 `WebSearch`。
- 新：`host/src/blade_agent/host/tool_host/webfetch.py` — `JinaWebFetchProvider`，结构对齐 `SearchToolProvider`：`name = "webfetch"`，`list_tools()` 返回单个 `WebFetch` ToolSpec，`call_tool()` 用 `httpx.AsyncClient` 调 `https://r.jina.ai/<url>`，使用 `Authorization: Bearer <JINA_API_KEY>` header，`Accept: text/markdown`。
- 改：`host/src/blade_agent/host/engine.py` — 在现有 `BRAVE_SEARCH_API_KEY` 条件注册块附近新增 `JINA_API_KEY` 条件注册。
- 改：`.env.example` — 新增 `JINA_API_KEY=` 与说明，调整 `# ==================== Web Search ====================` 段落表述（去掉 WebFetch 由 Brave 提供的暗示）。
- 测：`tests/test_webfetch_tool.py` — 单测 `_json_error` 路径、URL 拼接、未配置 key 时不注册（mock httpx）。

### 工具契约

```
WebFetch
  parameters:
    url    (string, required) — 要抓取的网页 URL
    prompt (string, optional) — Jina 支持的提取指令（5 词以内）
  返回: ToolResult.output = markdown 文本（≤ Jina 默认上限）
  失败: _json_error("...")，复用 search.py 的 helper 或抽到 _util.py
```

### 重要约束

- **不准引入 `subprocess` / 内建 `open()` / `Path.read_*`**（`tool_host` 目录硬性禁止，见 CLAUDE.md）。仅 `httpx` 网络调用。
- 复用 `core/protocols` 中的 `ToolProvider` Protocol（参考 `SearchToolProvider` 的写法即可）。
- 错误日志风格对齐 `search.py:221-230`。

## 二、只读分享链接

### 文件清单

#### 后端

- 改：`host/src/blade_agent/host/sessions/index.py` — `_ensure_schema()` 新增 `session_shares` 表创建：

```sql
CREATE TABLE IF NOT EXISTS session_shares (
    token        TEXT PRIMARY KEY,
    session_id   TEXT NOT NULL,
    created_by   TEXT,
    created_at   TEXT NOT NULL,
    expires_at   TEXT,                      -- NULL = 永不过期
    revoked      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_session_shares_session ON session_shares(session_id);
```

  在 `SessionIndex` 类上新增方法：`create_share(session_id, user_id, ttl_seconds=None) -> token`、`revoke_share(token)`、`resolve_share(token) -> session_id | None`（同时校验未过期、未撤销）、`list_shares(session_id) -> [...]`。

- 新：`server/src/blade_agent/server/routes/share.py` —
  - `POST /api/sessions/{session_id}/share` （需鉴权，校验 session 属于当前用户）→ 调 `index.create_share`，返回 `{token, url: "/share/<token>", expires_at}`
  - `DELETE /api/sessions/{session_id}/share/{token}` （需鉴权）→ `revoke_share`
  - `GET /api/share/{token}` **不加 `Depends`**，根据 token 反查 session_id，返回 `TurnProjection[]`（复用 `get_session_messages` 的内部 helper，不要重复实现读 JSONL 的逻辑——把它抽出成可复用函数）。撤销/过期返回 410。
  - 路由注册前用 `os.environ.get("BLADE_PUBLIC_SHARING", "").lower() == "true"` 判断，false 时整个 `include_router` 跳过。

- 改：`server/src/blade_agent/server/app.py` — 仅当 `BLADE_PUBLIC_SHARING` 开启时 `app.include_router(share_router)`。

- 改：`server/src/blade_agent/server/routes/config.py` — `RuntimeConfig` 新增 `publicSharingEnabled: bool` 字段。

- 测：`tests/test_share_routes.py` — 创建/撤销/过期/410/未授权访问他人 session 不能创建分享。

#### 前端

- 改：`web/packages/core/src/api/` 下相关 client 文件 — 新增 `createShare(sessionId)` / `revokeShare(...)` / `getSharedSession(token)` 三个方法。
- 新：`web/apps/web/src/pages/SharePage.tsx`（或就近放进现有 pages 目录）— 路由 `/share/:token`，从 query 拿 token，调 `getSharedSession`，渲染只读 `ChatView` (`isViewer=true`)，**不要 init socket**、**不要订阅 session**。
- 改：`web/apps/web/src/App.tsx` — Wouter 路由表新增 `/share/:token` → `<SharePage />`。注意：分享页应跳过登录守卫与全局 socket 初始化逻辑（现有架构若做不到无侵入，把守卫拆条件，以路径前缀 `/share/` 判定）。
- 改：会话视图工具栏组件（grep 现有 export 按钮位置） — 仅当 `useRuntimeFeaturesStore` 中 `publicSharingEnabled` 为 true 时显示"生成分享链接"按钮，点击后弹出对话框展示链接 + 复制按钮 + 撤销按钮。
- 改：`web/packages/core/src/stores/runtime-features-store.ts` — 同步存储 `publicSharingEnabled`。

### 关键决策提醒

- **D-05** 分享路由必须不走 auth；`get_current_user_id` 不能加。
- **D-03** 不暴露 workspace 文件：`GET /api/share/{token}` 只返回 `TurnProjection[]`，不要走 `/files`、`/exports/zip` 等任何路径。
- 前端 SharePage 必须确保**不初始化 socket、不发任何写请求**。

## 三、PostHog 前端集成

### 文件清单

- 改：`server/src/blade_agent/server/routes/config.py` — `RuntimeConfig` 新增 `posthogKey: str = ""`、`posthogHost: str = ""`，从 `POSTHOG_KEY` / `POSTHOG_HOST` env 读取。
- 改：`web/apps/web/src/main.tsx` —
  - `loadRuntimeConfig` 拿到 config 后，若 `posthogKey` 非空，动态注入 PostHog 官方 CDN snippet（`<script src="<eu|us>-assets.i.posthog.com/static/array.js">`），`onload` 后用 `window.posthog.init(...)`。**不走 npm + Vite optimizeDeps**——实测 Vite 优化过的 posthog-js 不发事件 POST，CDN snippet 是 PostHog 对 SPA 的官方推荐路径。
  - init 配置：`{ api_host, person_profiles: 'always', disable_session_recording: true, capture_pageview: true }`。
  - 把 `window.posthog` 通过 `setAnalyticsClient` 注入到 `@agent/core` 的 analytics 模块，业务代码用 `trackEvent()` 打点。
- 新：`web/packages/core/src/lib/analytics.ts` —
  - `trackEvent(name: "message_sent" | "skill_invoked" | "session_shared", props: Record<string, unknown>)`：内部判断 posthog 是否就绪，未就绪则 no-op，避免业务代码到处 if。
- 改：业务事件埋点：
  - `useChat`（`web/packages/core/src/hooks/useChat.ts` 或同等位置）发送消息时调 `trackEvent("message_sent", { session_id, skill_id })`
  - 技能调用入口（grep `skill_invoked` / 现有技能选择组件）调 `trackEvent("skill_invoked", { skill_id, session_id })`
  - SharePage 创建 token 成功后调 `trackEvent("session_shared", { session_id })`
- 改：`.env.example` — `# ==================== Observability ====================` 段落新增 `# POSTHOG_KEY=` 与 `# POSTHOG_HOST=` 注释行。

### 隐私 / 默认值

- `disable_session_recording: true` — 不开 session replay
- `person_profiles: 'always'` — PostHog 项目级默认是 `identified_only`，设为 `always` 允许匿名访客事件落库（公网展示版很多访客不会登录）
- 不调 `posthog.identify()` —— 不强制把后端 user_id 关联到 PostHog；后续若需要做留存分析，再在 auth-store 里追加调用
- 默认 host `https://us.i.posthog.com`，允许 `POSTHOG_HOST` 覆盖到自部署

## 测试策略

- **后端**：`uv run pytest tests/test_webfetch_tool.py tests/test_share_routes.py`
- **Lint**：`uv run ruff check core/src/ tui/src/ host/src/ server/src/ tests/`
- **前端**：`cd web && pnpm typecheck && pnpm lint`
- **手测**：本地起服务，配置 `JINA_API_KEY` + `BLADE_PUBLIC_SHARING=true` + `POSTHOG_KEY`（用 PostHog 测试项目），跑 demo session 验证：
  1. agent 调 WebFetch 抓个网页正文
  2. 点"生成分享链接"，复制后开无痕窗口访问，能看到只读聊天，无输入框，network 无写请求
  3. PostHog 仪表盘看到 `message_sent` / `session_shared` 事件
- **离线回归**：清空对应 env，确认工具不注册、分享按钮不显示、PostHog SDK 不加载（network 面板无 posthog 请求）。

## 风险与已知边界

- **Jina 限流**：免费档调用频率有限，公网 demo 用户量不大应不致触顶；触顶时 Jina 返回 429，按现有错误风格透出即可。
- **分享 token 撞库**：用 `secrets.token_urlsafe(32)` 生成，不可枚举。
- **PostHog SDK 体积**：动态 import 而非顶层 import，避免内网部署用户拉到这部分代码（实际仍会进 bundle，但不执行；如需进一步隔离，后续可拆 chunk，本次不做）。
- **CI 行数检查**：单文件 < 1500 行硬限制。`sessions/index.py` 当前接近上限时，新增的 share 方法考虑放到 `sessions/share_index.py` 辅助模块，由 `SessionIndex` 委托。Codex 实现时如发现超标须自动拆分。

## 决策追踪

需求文档对应：D-01 ~ D-12 已逐条体现在上述文件清单与契约中，Codex 实现时勿额外脑补。
