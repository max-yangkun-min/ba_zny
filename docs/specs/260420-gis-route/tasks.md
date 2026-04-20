# 实施计划

- [x] 1. 新增 gis skill（独立仓库）+ 后端 REST endpoint
  - **文件**:
    - `~/code-space/skill_registry_data/default/gis/SKILL.md`（新增）
    - `~/code-space/skill_registry_data/default/gis/tools.py`（新增，5 个 @tool）
    - `server/src/blade_agent/server/routes/gis.py`（新增）
    - `server/src/blade_agent/server/app.py`（挂载新 router）
    - `tests/server/test_gis_routes.py`（新增）
    - `.env.example`（加 `BLADE_GIS_MAP_URL=`）
  - **做什么**:
    - SKILL.md 用 YAML frontmatter（name=gis，description 20 词内中文）+ 说明 5 个工具 + 约定 `session_dir`/.agent/gis/*.json
    - tools.py 内定义辅助函数 `_read_json` / `_write_json` / `_new_id` / `_now_iso`，5 个 `@tool` 通过 `typing.Annotated[str, InjectedToolArg]` 注入 `session_dir`；每次写入后读回全量，返回 `{ok, message, _meta: {bridge: {action, payload}}}`
    - REST endpoint `GET /api/gis/{session_id}/state`：按 session_id 定位 session 目录（参考现有 session 路由 resolve 逻辑），读 `.agent/gis/goals.json` 和 `resources.json`；不存在返回 `{"goals": [], "resources": []}`
    - 测试：空 session、有数据、非法 sessionId 三用例
  - **完成标准**:
    - `uv run pytest tests/server/test_gis_routes.py` 通过
    - TUI 启动后能通过语义搜索发现 gis skill，手工在 TUI 里让 agent 调用 `gis_goal_upsert(title="test")` 后 `workspace/.agent/gis/goals.json` 内容正确
    - 新工具返回的 JSON 中 `_meta.bridge.action` 与 design.md 表格一致
  - **关联决策**: D-03, D-05, D-06, D-08, D-09

- [x] 2. 前端 /gis 路由 + 布局 + store + socket bridge 分发
  - **文件**:
    - `web/apps/web/src/pages/GisPage.tsx`（新增）
    - `web/apps/web/src/components/gis/GisShell.tsx`（新增）
    - `web/apps/web/src/components/gis/left/{LeftPanel,GoalsPanel,ResourcesPanel}.tsx`（新增）
    - `web/apps/web/src/components/gis/center/{CenterPanel,MapFrame}.tsx`（新增）
    - `web/apps/web/src/components/gis/right/RightPanel.tsx`（新增）
    - `web/packages/core/src/stores/gis-store.ts`（新增）
    - `web/packages/core/src/api/gis-api.ts`（新增）
    - `web/packages/core/src/hooks/use-gis.ts`（新增 React Query hook）
    - `web/apps/web/src/App.tsx`（加路由）
    - `web/packages/core/src/api/socket.ts`（`_applyProjectionSideEffects` 扩展 action 分发）
  - **做什么**:
    - 布局参考 `components/ship-attack/ShipAttackShell.tsx`，左/中/右三列；左列内部再用 `PanelGroup direction="vertical"` 三分段；中列内部 vertical 二分段
    - `GoalsPanel` / `ResourcesPanel` 纯渲染列表（title + status badge + priority），空态有引导文案"让 AI 帮你添加第一个目标"
    - `MapFrame` iframe src 从后端 `/api/config` 或 `BLADE_GIS_MAP_URL` 读（若该机制不存在，本任务增加最小 `/api/config` endpoint 暴露该字段），src 为空时渲染占位卡片；订阅 `gis-store.pendingMapCmds`，via `useEffect` 一一 postMessage 后 consume
    - `gis-store` 按 sessionId 分组，`setGoals` / `setResources` / `pushMapCommand` / `consumeMapCommand`，原子 selector
    - `use-gis.ts` 用 TanStack Query 首次拉取 `/api/gis/:sid/state`，成功回写 store
    - `socket.ts` 的 `tool_bridge` 分支改为：按 `action` 前缀分流；`gis.goals.updated` / `gis.resources.updated` 写 store；`map.highlight`（或所有 `map.*`）推入 pendingMapCmds；其他走原 `postToParent`
  - **完成标准**:
    - `cd web && pnpm typecheck && pnpm lint` 通过
    - dev server 起起来，访问 `/gis/<现有 sid>` 渲染三列布局，chat 可用
    - chat 中让 agent 调用 gis_goal_upsert，左侧 Goals 列表立即刷新
    - curl `/api/gis/:sid/state` 返回正确结构
    - 刷新页面后 goals 持久显示（走 REST 初次加载）
  - **关联决策**: D-01, D-02, D-04, D-07

- [x] 3. gis skill 迁移到 daily 组织 + targets 扩展
  - **文件**:
    - `~/code-space/skill_registry_data/daily/skills/gis/metadata.json`（新增）
    - `~/code-space/skill_registry_data/daily/skills/gis/versions/1.0.0/{SKILL.md,tools.py}`（新增）
    - `~/code-space/skill_registry_data/daily/tests/gis/`（新增独立 uv 工程 + pytest）
    - `~/code-space/skill_registry_data/daily/docs/gis/sandbox-requirements.md`（新增）
    - `server/src/blade_agent/server/routes/gis.py`（扩展 targets）
    - `tests/server/test_gis_routes.py`（扩展 targets）
    - `web/apps/web/src/components/gis/left/TargetsPanel.tsx`（新增）
    - `web/apps/web/src/components/gis/left/LeftPanel.tsx`（扩展四分栏）
    - `web/packages/core/src/{schemas/gis.ts,stores/gis-store.ts,hooks/use-gis.ts,api/socket.ts}`（扩展 targets）
    - `docs/specs/260420-gis-route/{requirements,design,tasks}.md`（同步更新）
  - **做什么**:
    - 按 `daily/skills + daily/tests + daily/docs` 组织迁移 gis skill，并删除旧的 `default/gis`
    - 新增 `gis_target_upsert` / `gis_target_delete` 两个工具，维护 `targets.json`
    - 后端 `/api/gis/:sessionId/state` 返回 `targets`
    - 前端左列新增打击清单面板，store 与 socket 分发支持 `gis.targets.updated`
    - 文档补充 targets schema、bridge action 和 daily 测试说明
  - **完成标准**:
    - `uv run pytest tests/server/test_gis_routes.py` 通过
    - `uv run ruff check server/src/ tests/` 通过
    - `cd web && pnpm typecheck && pnpm lint` 通过
    - `cd ~/code-space/skill_registry_data/daily/tests/gis && uv run pytest` 通过
  - **关联决策**: D-02, D-03, D-04, D-06a, D-08

## 验证命令汇总

```bash
# 后端
uv run pytest tests/server/test_gis_routes.py
uv run ruff check server/src/ tests/

# 前端
cd web && pnpm typecheck
cd web && pnpm lint

# 端到端手测
uv run uvicorn blade_agent.server.app:create_app --factory --port 8020
cd web && pnpm dev
# 访问 http://localhost:5927/gis/<sid>
```

## 任务依赖

任务 2 依赖任务 1（前端需要 REST endpoint 存在，且需要 skill 工具的 `_meta.bridge` action 名定稿）。
