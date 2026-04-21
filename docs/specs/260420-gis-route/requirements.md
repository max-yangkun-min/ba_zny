# 需求文档 · /gis 路由（AI + RTS 模拟）

## 简介

新增前端路由 `/gis/:sessionId`，作为"AI + 即时战略游戏"模拟的工作台。用户在同一界面中浏览地图、管理目标、资源与打击清单、与 AI 助手对话，由 AI 通过工具调用对"目标清单 / 资源清单 / 打击清单"做 CRUD，通过 postMessage 操控嵌入的地图 iframe。

本次目标是搭建骨架 + 跑通一条端到端链路（AI 新增一个目标 → 前端列表刷新；AI 高亮一个地图标记 → 地图响应），不追求完整 RTS 能力。

## 关键决策

- **D-01**：路由形态为 `/gis/:sessionId`，复用现有 session 体系，chat 即该 session 的 chat，与 `/chat/:sessionId` 对称
- **D-02**：布局为三列 + 中列上下分栏。左列 4 段（目标清单、资源清单、打击清单、文件夹），中列上方地图 iframe、下方现有 `PreviewPanel`，右列 `ChatView`
- **D-03**：goals/resources/targets 的"唯一真相"是 workspace 文件 `workspace/.agent/gis/goals.json`、`resources.json`、`targets.json`；LLM 工具通过 `ctx.runtime.file_system` 读写；工具结果通过 `_meta.bridge` 广播 `gis.goals.updated` / `gis.resources.updated` / `gis.targets.updated` 事件给前端
- **D-04**：前端 `gis-store`（Zustand，按 sessionId 分组）仅作缓存；进入路由时通过新的 REST endpoint `/api/gis/:sessionId/state` 拉取一次；后续由 socket 事件增量更新
- **D-05**：goals 的 schema 草案：`{ id, title, description?, status: "pending" | "active" | "done" | "cancelled", priority: 1|2|3, created_at, updated_at }`
- **D-06**：resources 的 schema 草案：`{ id, name, type: string, quantity: number, unit?: string, location?: string, note?, created_at, updated_at }`（`type` 开放字符串，便于业务方自定义"人力 / 装备 / 金钱"等类别）
- **D-06a**：targets 的 schema 草案：`{ id, name, description?, location?, lat?, lng?, status: "pending" | "active" | "done" | "cancelled", priority: 1|2|3, created_at, updated_at }`；其中 `lat` / `lng` 要么同时存在，要么同时为空
- **D-07**：postMessage 协议骨架：envelope `{ __bladeBridge: true, direction: "agent-to-host" | "host-to-agent", action: string, payload: any }`，复用 `examples/embed-host-demo.html` 的约定。本次实现 `map.highlight`（host→map 方向，从 `_meta.bridge` 透传给 iframe）作为唯一样例 action
- **D-08**：工具以**外部 skill** 形式提供，不新增 ToolProvider，不改 host 代码。在 `~/code-space/skill_registry_data/std_skills/gis/` 下提供 SKILL.md + tools.py，在 `daily/tests/gis/` 下提供独立 uv 测试工程，在 `daily/docs/gis/` 下提供开发文档。共 7 个 `@tool`：`gis_goal_upsert` / `gis_goal_delete` / `gis_resource_upsert` / `gis_resource_delete` / `gis_target_upsert` / `gis_target_delete` / `gis_map_highlight`。落盘通过 `session_dir: Annotated[str, InjectedToolArg]` 注入，用 Python stdlib 读写 `{session_dir}/.agent/gis/{goals,resources,targets}.json`。`.env` 的 `BLADE_SKILL_PATHS` 保证新 session 自动把 gis skill 快照到 `skill_root`；LLM 依靠语义搜索选中它
- **D-09**：GIS 地图 iframe 的 URL 从 `.env` 读取（`BLADE_GIS_MAP_URL`），默认 `about:blank` + 占位文案"未配置 GIS 地图 URL"
- **D-10**：所有文档、UI 文案、提交信息用中文；代码标识符用英文

## 需求

### 需求 1 - 路由与布局

**用户故事：** 作为非技术用户，我希望访问 `/gis/<会话id>` 看到一个三列工作台，以便在同一屏内并行浏览地图、管理目标/资源/打击清单、与 AI 对话。

#### 验收标准

1. 当访问 `/gis/:sessionId` 时，系统应该渲染三列布局：左列宽度默认 280px，中列自适应，右列默认 420px
2. 左列应该自上而下包含四个面板：目标清单、资源清单、打击清单、文件夹；每个面板高度可拖拽调整
3. 中列应该上下分栏：上方地图 iframe，下方 `PreviewPanel`；分割条可拖拽
4. 右列应该渲染现有 `ChatView`，使用该 sessionId
5. 当 sessionId 对应的 session 不存在时，系统应该提示"会话不存在"并提供"创建新 GIS 会话"按钮（复用现有 session 创建 API）

### 需求 2 - AI 对目标/资源/打击清单做 CRUD

**用户故事：** 作为用户，我希望在对话中让 AI 帮我"新增一个目标'占领东部港口'"，以便目标立即出现在左侧目标清单中。

#### 验收标准

1. 当 AI 调用 `gis_goal_upsert` 工具时，系统应该把目标写入 `workspace/.agent/gis/goals.json`
2. 当工具执行成功时，系统应该通过 `_meta.bridge` 广播 `{ action: "gis.goals.updated", payload: { goals: [...] } }`
3. 前端接收到 `gis.goals.updated` 事件时，应该更新 `gis-store` 并重新渲染目标清单
4. resources 同理，通过 `gis_resource_upsert` 工具
5. targets 同理，通过 `gis_target_upsert` 工具，并广播 `gis.targets.updated`
6. 当用户手动刷新页面或首次进入时，前端应该调用 `/api/gis/:sessionId/state` 一次性拉取 goals/resources/targets 快照
7. 当 goals.json、resources.json 或 targets.json 不存在时，后端应该返回空数组而非报错

### 需求 3 - 地图 iframe 与 postMessage 骨架

**用户故事：** 作为用户，我希望 AI 说"高亮杭州"时地图上的杭州点会变红，以便验证 AI 和地图打通。

#### 验收标准

1. 地图 iframe 的 `src` 从 `BLADE_GIS_MAP_URL` 读取；未配置时显示占位文案
2. 当 AI 调用 `gis_map_highlight(city_ids)` 工具时，系统应该通过 `_meta.bridge` 广播 `{ action: "map.highlight", payload: { cityIds: [...] } }`
3. 前端接收该 bridge 事件时，应该通过 `iframe.contentWindow.postMessage` 转发给地图 iframe，使用 envelope `{ __bladeBridge: true, direction: "host-to-agent", action, payload }`（保持与 embed-host-demo.html 兼容）
4. 本次不实现 iframe → host 的反向通信（地图事件回传 chat）；但预留 `window.addEventListener("message")` 钩子位置，加 TODO 注释

### 需求 4 - 样例工具与可演示性

**用户故事：** 作为开发者，我希望首个 PR 合并后马上能在 TUI/web 里演示完整链路，以便后续迭代有基础。

#### 验收标准

1. `~/code-space/skill_registry_data/std_skills/gis/` 下应包含 SKILL.md + tools.py，`daily/tests/gis/` 下应包含独立 uv 测试工程，`daily/docs/gis/` 下应包含开发文档；共 7 个工具：`gis_goal_upsert`、`gis_goal_delete`、`gis_resource_upsert`、`gis_resource_delete`、`gis_target_upsert`、`gis_target_delete`、`gis_map_highlight`
2. SKILL.md 的 description 和每个工具的 `description` 应该用中文且精简（SKILL.md 20 词内、tool 20 词内），便于语义搜索和 LLM 选择
3. 配好 `BLADE_SKILL_PATHS` 后，新建 session 时 skill 自动快照到 `skill_root`，LLM 在 TUI 和 web chat 两种入口都能通过语义搜索调用到
4. `docs/specs/260420-gis-route/` 下应同时存在 requirements.md / design.md / tasks.md 三份文档
