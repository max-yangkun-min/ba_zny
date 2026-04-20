# 技术设计 · /gis 路由

## 架构概览

```
┌──────────────────────────── Browser ────────────────────────────┐
│                                                                  │
│  /gis/:sessionId                                                 │
│  ┌───────────┬──────────────────────────┬────────────────────┐ │
│  │  Goals    │    GIS Map iframe        │                    │ │
│  │  Panel    │    (src=BLADE_GIS_MAP_URL)│                    │ │
│  │           │    postMessage ↕         │    ChatView        │ │
│  ├───────────┤──────────────────────────┤    (existing)      │ │
│  │ Resources │                          │                    │ │
│  │  Panel    │    PreviewPanel          │                    │ │
│  │           │    (existing)            │                    │ │
│  ├───────────┤                          │                    │ │
│  │ Targets   │                          │                    │ │
│  │  Panel    │                          │                    │ │
│  ├───────────┤                          │                    │ │
│  │  Files    │                          │                    │ │
│  │  Panel    │                          │                    │ │
│  └───────────┴──────────────────────────┴────────────────────┘ │
│        ↑                      ↑                    ↓            │
│        │                      │                    │            │
│   gis-store           iframe.postMessage     chat:send          │
│   (Zustand)                                                     │
└─────────┼──────────────────────┼───────────────────┼────────────┘
          │                      │                   │
          │ REST initial load    │ bridge dispatch   │ WebSocket
          │ GET /api/gis/:sid/state                 │
          ▼                      ▲                   ▼
    ┌─────────────────────────────────────────────────────┐
    │                    Server                            │
    │  - GET /api/gis/:sid/state                           │
    │  - Socket.io broadcast (turn:patch 带 tool_bridge)   │
    └─────────────────────────────────────────────────────┘
                            │
                            ▼ SkillRunner
    ┌─────────────────────────────────────────────────────┐
    │  ~/code-space/skill_registry_data/std_skills/gis/  │
    │  ├── metadata.json                                   │
    │  └── versions/1.0.0/                                 │
    │      ├── SKILL.md                                    │
    │      └── tools.py                                    │
    │      - gis_goal_upsert       ─┐                      │
    │      - gis_goal_delete        │ 读写                 │
    │      - gis_resource_upsert    ├→ {session_dir}/      │
    │      - gis_resource_delete    │   .agent/gis/*.json  │
    │      - gis_target_upsert      │                      │
    │      - gis_target_delete      │                      │
    │      - gis_map_highlight     ─┘                      │
    └─────────────────────────────────────────────────────┘
```

## 数据模型

### goals.json（workspace/.agent/gis/goals.json）

```json
[
  {
    "id": "g_01HXYZ...",
    "title": "占领东部港口",
    "description": "切断敌方补给线",
    "status": "active",
    "priority": 1,
    "created_at": "2026-04-20T10:30:00Z",
    "updated_at": "2026-04-20T10:30:00Z"
  }
]
```

字段：
- `id`: string，ULID 或 `g_` + 短 uuid
- `title`: string，必填
- `description`: string，可选
- `status`: `"pending" | "active" | "done" | "cancelled"`
- `priority`: 1|2|3，1=高
- 时间戳 ISO 8601

### resources.json

```json
[
  {
    "id": "r_01HXYZ...",
    "name": "步兵一营",
    "type": "人力",
    "quantity": 300,
    "unit": "人",
    "location": "杭州",
    "note": "满编",
    "created_at": "...",
    "updated_at": "..."
  }
]
```

字段：
- `id`: `r_` + 短 uuid
- `name`、`type`、`quantity` 必填；`unit`、`location`、`note` 可选
- `type` 开放字符串

### targets.json

```json
[
  {
    "id": "t_01HXYZ...",
    "name": "某指挥部",
    "description": "优先压制",
    "location": "东侧高地",
    "lat": 30.2741,
    "lng": 120.1551,
    "status": "active",
    "priority": 1,
    "created_at": "2026-04-20T10:30:00Z",
    "updated_at": "2026-04-20T10:30:00Z"
  }
]
```

字段：
- `id`: `t_` + 短 uuid
- `name`: 必填
- `description`、`location` 可选
- `lat` / `lng`: 可选浮点，必须成对出现
- `status`、`priority`、时间戳规则与 goals 一致

## _meta.bridge 协议

7 个工具全部通过 `_meta.bridge` 广播事件给前端。前端 socket.ts 在 `tool_bridge` block 到达时根据 `action` 分发：

| tool                   | bridge action             | payload                      |
|------------------------|---------------------------|------------------------------|
| gis_goal_upsert        | `gis.goals.updated`       | `{ goals: Goal[] }` 全量     |
| gis_goal_delete        | `gis.goals.updated`       | `{ goals: Goal[] }` 全量     |
| gis_resource_upsert    | `gis.resources.updated`   | `{ resources: Resource[] }`  |
| gis_resource_delete    | `gis.resources.updated`   | `{ resources: Resource[] }`  |
| gis_target_upsert      | `gis.targets.updated`     | `{ targets: Target[] }`      |
| gis_target_delete      | `gis.targets.updated`     | `{ targets: Target[] }`      |
| gis_map_highlight      | `map.highlight`           | `{ cityIds: string[] }`      |

**全量广播**：简化前端 merge 逻辑，首版不做增量 patch。

## postMessage 协议骨架

沿用 `examples/embed-host-demo.html` 约定：

```ts
type BridgeEnvelope = {
  __bladeBridge: true
  direction: "host-to-agent" | "agent-to-host"
  action: string
  payload: unknown
  meta?: { sessionId?: string; timestamp?: number }
}
```

本次只实现 **host(web) → map(iframe)** 单向：`map.highlight`。`agent-to-host` 反向通道加 TODO 注释占位。

## 文件清单

### 新增

**skill（不在本仓库，在 `~/code-space/skill_registry_data/daily/`）**
- `std_skills/gis/metadata.json` — 版本索引
- `std_skills/gis/versions/1.0.0/SKILL.md` — YAML frontmatter（name/description）+ 中文文档，描述 7 个工具
- `std_skills/gis/versions/1.0.0/tools.py` — 7 个 `@tool` 函数；共享辅助：`_read_json(session_dir, name)`、`_write_json(...)`；用 `typing.Annotated` + `InjectedToolArg` 注入 `session_dir`
- `daily/tests/gis/` — 独立 uv 工程的 pytest 测试
- `daily/docs/gis/sandbox-requirements.md` — 开发文档

**server（仓库内）**
- `server/src/blade_agent/server/routes/gis.py` — 新 router，`GET /api/gis/{session_id}/state` 读三个 JSON 快照（不存在返回空数组），注册到 `app.py`

**web（仓库内）**
- `web/apps/web/src/pages/GisPage.tsx` — 顶级路由页，解析 `:sessionId` + `GisSessionRoute`
- `web/apps/web/src/components/gis/GisShell.tsx` — 三列布局（参考 `ShipAttackShell`）
- `web/apps/web/src/components/gis/left/GoalsPanel.tsx`
- `web/apps/web/src/components/gis/left/ResourcesPanel.tsx`
- `web/apps/web/src/components/gis/left/TargetsPanel.tsx`
- `web/apps/web/src/components/gis/left/LeftPanel.tsx` — 上下四段（Goals/Resources/Targets/Files）用 `PanelGroup direction="vertical"`；Files 复用 `WorkspaceFilesPanel`
- `web/apps/web/src/components/gis/center/MapFrame.tsx` — iframe + `useRef` 拿 contentWindow，订阅 gis-store 的 bridge 指令做 `postMessage`
- `web/apps/web/src/components/gis/center/CenterPanel.tsx` — 上下分栏：MapFrame + `PreviewPanel`
- `web/apps/web/src/components/gis/right/RightPanel.tsx` — 包 `ChatView`
- `web/packages/core/src/stores/gis-store.ts` — Zustand，按 sessionId 分组 `{goals, resources, targets, pendingMapCmds}`；提供 `setGoals`、`setResources`、`setTargets`、`pushMapCommand`、`consumeMapCommand`
- `web/packages/core/src/api/rest.ts`（或新增 `gis-api.ts`） — `fetchGisState(sessionId)` 调 REST
- `web/packages/core/src/hooks/use-gis.ts` — React Query hook 包装 fetchGisState

### 修改

- `web/apps/web/src/App.tsx` — MainApp 里新增 `<Route path="/gis/:sessionId" component={GisSessionRoute} />`（放在 `/chat/:sessionId` 附近）
- `web/packages/core/src/api/socket.ts` — `_applyProjectionSideEffects` 中 `tool_bridge` 分支：根据 action 前缀分流
  - `gis.goals.updated` / `gis.resources.updated` / `gis.targets.updated` → 写入 `gis-store`
  - `map.highlight` → 推入 `gis-store.pendingMapCmds`（由 `MapFrame` 消费）
  - 其他 action → 保持现有 `postToParent` 行为
- `.env.example` — 加 `BLADE_GIS_MAP_URL=` 行

## 关键技术决策

1. **全量而非增量**：工具每次写完都读回整个列表作为 `_meta.bridge.payload`，前端 store 直接 `set`。简化 merge，首版 <50 条记录无性能压力
2. **skill 级共享辅助函数**：`tools.py` 顶部定义 `_read_json(session_dir, name)` / `_write_json(session_dir, name, data)` 封装落盘，7 个 `@tool` 全部复用，避免重复
3. **目录自动创建**：`_write_json` 首次写入时 `Path(...).parent.mkdir(parents=True, exist_ok=True)`
4. **ID 生成**：`tools.py` 内 `import secrets; "g_" + secrets.token_hex(6)`，不引入 ulid 依赖
5. **MapFrame 消费 pending 命令**：gis-store 维护 `pendingMapCmds: BridgeEnvelope[]`，MapFrame 用 `useEffect` 订阅，消费后 `consumeMapCommand(cmdId)` 清空。避免 MapFrame 未挂载时命令丢失
6. **首次加载 vs 流式一致性**：
   - 首次进入 `/gis/:sid` → `useGisState(sid)` → REST → 写 store
   - 后续流式事件 → socket → 写 store
   - 两条路径同一个 store，保证 CLAUDE.md 强调的"流式/历史一致性"
7. **会话不存在时**：`GisSessionRoute` 先查 session 存在性，不存在显示"会话不存在 + 创建新 GIS 会话"按钮，按钮调现有 session 创建 API 后跳转
8. **环境变量注入前端**：`BLADE_GIS_MAP_URL` 通过后端 `/api/config` endpoint 暴露给前端（避免前端 Vite env 硬编码），或 server 在 HTML 注入 `window.__CONFIG__`——调研后选用已有机制；若已有 `/api/config` 则扩展它

## 测试策略

- **skill 工具**：`~/code-space/skill_registry_data/default/gis/` 下不跑单测（属于配置仓库）；在 blade-agent 里加一个轻量 e2e：起 TUI → 让它 "新增目标 X" → 验证 workspace 文件
- **skill 工具**：在 `~/code-space/skill_registry_data/daily/tests/gis/` 下提供独立 `uv run pytest` 测试，覆盖 7 个工具
- **server**：`tests/server/test_gis_routes.py` —— 空状态、有数据、非法 sessionId 三用例
- **web**：无强制单测；手动 dev 验证：
  - 进入 `/gis/<existing-sid>` 布局正确（左列四段）
  - chat 输入 "加一个叫 X 的目标"，左侧 Goals 出现新条目
  - chat 输入 "删除 X"，Goals 消失
  - chat 输入 "高亮杭州"（需 BLADE_GIS_MAP_URL 指向 embed-host-demo.html 改造版，或先只看 bridge 日志）

## 安全 & 边界

- workspace 隔离：skill 工具只访问 `session_dir` 下的路径，`session_dir` 由 host 注入，skill 无法逃逸
- 空数据容错：`_read_json` 文件不存在返回 `[]`，JSON 解析失败记 warning 返回 `[]`
- 并发写入：首版单 session 单用户，不处理。未来如需，可加文件锁或改用 SQLite

## 非目标（本次不做）

- iframe → host 反向通信（仅占位 listener）
- 左侧面板的手动 + / 编辑 / 删除按钮（完全 AI 驱动）
- goals 的子任务、依赖、甘特图
- 时间流 UI（preview 区本次仅复用 PreviewPanel）
- 多 session 间 goals 共享
- goals/resources 的服务端 API 写入端点（写入只通过 skill 工具）
