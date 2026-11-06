# 技术设计 · 百变BA 一期

需求见 [requirements.md](requirements.md)，不变量编号 I1–I8 沿用需求文档。机制背景见 [mechanism.md](mechanism.md)。本文件给出契约、归属和时序；具体命名可等价调整，但不得改变不变量。

## 0. 命名

代码里统一把「百变包」叫 **pack**（目录、表、类型都用这个词），「最终清单」叫 **profile**。面向用户的文案用「百变包」「我的百变」。

## 1. 总体

```mermaid
flowchart LR
  subgraph Go["ba（Go）"]
    STORE[(pack 表)] --> RES[profile 计算]
    RES --> API["GET /api/profile"]
    EVIN["POST /api/packs/{name}/events"] --> EVQ[(pack_event)]
    EVQ --> FN[packfn：wazero + QuickJS]
    FN --> ROUTE[标签路由 + 限额]
    ROUTE --> SEND[现有可靠输入通道]
    REC[(pack_record)] --> CHG[数据变化事件]
    CHG --> EVQ
  end
  API --> WEB[内置 Web 外壳]
  API --> PREP[runner 运行准备：hooks]
  SEND --> LOOP[agent loop（不改）]
  LOOP -- 包数据工具 --> REC
  WEB -- iframe 桥 --> REC
```

后端逻辑优先放 Go（I8）。数据库表结构沿用仓库现有的迁移方式（以代码为准，实现前先确认 Go 侧表由谁建）。PostgreSQL 与 SQLite 都要能跑，生产是 PostgreSQL。

## 2. pack 清单（`pack.json`）

一期支持的字段（未知字段忽略并记 warning）：

```json
{
  "name": "case-desk-lite",
  "version": "0.1.0",
  "title": "案件台",
  "layout": [
    {"op": "hide", "target": "right.browser"},
    {"op": "add", "region": "nav", "component": "case-desk-lite.board", "after": "nav.connectors"}
  ],
  "components": [
    {"id": "case-desk-lite.board", "title": "案件台", "kind": "iframe", "entry": "ui/board.html", "regions": ["nav"]}
  ],
  "persona": "persona.md",
  "hooks": {"PreToolUse": [{"matcher": "...", "hooks": [{"type": "command", "command": "..."}]}]},
  "collections": [
    {"name": "cases", "title": "案件", "fields": {"case_no": "string", "title": "string", "next_deadline": "date", "status": "string"}}
  ],
  "triggers": [
    {
      "id": "court-mail",
      "on": "event:mail",
      "function": "fn/court.js",
      "deliver": {"missing": "create", "session_title": "{case_no} 案件", "busy": "queue"}
    }
  ],
  "limits": {"daily_wakeups": 50, "consecutive_event_turns": 6}
}
```

- `layout` 操作一期只有 `hide`、`show`、`add`、`move`；目标是稳定的组件 ID。
- `hooks` 段与现有 `hook.json` 的 `hooks` 段格式相同（`core/src/blade_agent/core/hooks.py`、`host/.../resources/hooks.py` 的校验规则同样适用）。
- `persona` 是一段 Markdown，作为 Context 来源注入（走 ContextProjector，稳定 ID，内容变化才注入）。
- 一期**不支持** pack 自带 Skill、MCP、组织层与项目层叠加；这些往后放。

## 3. 存储与归属

| 表（示意） | 说明 |
|---|---|
| `pack_version(name, version, manifest, files, digest, author_user_id, created_at)` | 版本只增不改；`files` 存小文件内容（界面 HTML、函数 JS、persona），单包总量上限写在代码常量里 |
| `pack_install(user_id, name, version, enabled, source, updated_at)` | `source`：`builtin`、`user`（助手或用户写的）、`fixture`（开发导入） |
| `pack_route(user_id, pack, tag, session_id, created_at)` | 标签 → 对话，一个标签可对应多个对话 |
| `pack_event(id, user_id, pack, dedupe_key, type, payload, status, reason, created_at)` | 唯一约束 `(user_id, pack, dedupe_key)`；`status`：`pending/delivered/skipped/failed` |
| `pack_delivery(event_id, session_id, status, …)` | 一对多时每个对话一行，各自去重 |
| `pack_record(user_id, pack, collection, id, data, rev, updated_at)` | 包数据；按用户隔离 |

归属登记（I2）：路由、事件、数据都带 `pack` 字段；profile 只从「启用中」的包计算，所以停用即撤销界面、hook、触发；路由和数据保留但不再被使用。

内置「原版」包：`builtin/packs/original/pack.json`，声明当前界面的区域和组件 ID。一期只把**右侧栏**和**左侧导航**登记为可组合区域，其余区域保持现状，但在清单里登记为固定区域，避免假装可改。保留区组件在原版包里标 `"reserved": true`。

## 4. profile 计算与接口

- Go 实现。基础 profile 读取原版清单及现有管理员导航配置（`user_preferences` 的 `__platform__` / `nav.runtime_config`），保留当前顺序，包括管理员链接的位置；不增加 Python 调用。商店的基础位置是第一个分组成员所在处。名称、图标与能力可用性继续由现有 Web 注册表消费。
- 在此基础上叠加启用的包：`builtin` → `fixture` → `user`，普通同层包按名称；用户包 `my-layout` 固定在用户层最后，覆盖其他包的布局选择。补丁校验和最终计算调用同一个合成器、使用相同顺序；只拒绝本次新增操作的错误，旧的可选包引用失效保留 warning，不阻断无关调整。
- 包组件 ID 不得与原版组件（含管理员固定链接）重名，保存时拒绝；合成器遇到重复 ID 也不覆盖已登记组件的身份或 reserved。`nav.home` / `nav.chats` 代表固定的新建对话与历史入口，登记在 fixed 区并标 reserved，不接新 renderer。`nav.store` 的存在与位置由最终 profile 决定；用户分组偏好只控制是否展开成分组，不能重建已隐藏的商店。
- 输出：

```json
{
  "version": "sha256 前 12 位",
  "regions": {
    "nav": [{"id": "nav.connectors", "title": "连接器"}, {"id": "case-desk-lite.board", "title": "案件台", "pack": "case-desk-lite", "kind": "iframe"}],
    "right": [{"id": "right.files"}, {"id": "right.plan"}]
  },
  "hidden": ["right.browser"],
  "packs": [{"name": "case-desk-lite", "version": "0.1.0", "title": "案件台"}],
  "agent": {"hooks": [], "persona": [{"pack": "case-desk-lite", "text": "…"}], "collections": [{"pack": "case-desk-lite", "name": "cases", "fields": {}}]},
  "warnings": []
}
```

- `GET /api/profile`（登录用户）：返回上面内容。带版本号的结果按用户缓存，启用状态、版本或管理员基础导航变化时失效；管理员在当前页面保存导航后重新取 profile。
- 变化通知：沿用现有 Socket.IO 用户通道，发 `profile:changed {version}`；前端收到后重新拉取。
- `GET/POST /api/packs`、`POST /api/packs/{name}/enable|disable`、`POST /api/packs/reset`（停用全部 `user` 与 `fixture` 包，即恢复原版）。
- `POST /api/packs/import`：仅开发与测试用，从服务器本地目录导入一个包为 `fixture`，需管理员。
- runner 准备 hooks 时把 profile 里的 hooks 与现有已安装 hook 合并（现有入口：`server/.../routes/internal_runner.py` 的 `get_hook_configs` → `prepare_run(section="hooks")`）。优先在 Go 侧合并；若必须经 Python，说明原因并证明没有同步 IO 进入事件循环。

## 5. 前端外壳

- SDK 优先：`@blade-hq/agent-client` 增加 `client.profile.get()` 与 `profile:changed` 订阅；内置 Web 消费它。
- 右侧栏改为**组件注册表**：每个页签一条登记 `{id, title, available(ctx), load: () => import(...)}`。页签列表 = profile 的 `regions.right` 中、当前可用的那些，按 profile 顺序。
- 自动弹出统一走注册表：`revealRightTab(id)` 与 `markRightTabUnread(id)`，被隐藏的组件直接忽略。现有直接切页签的入口全部改走它（至少 `web/apps/web/src/agent/lib/sandbox-browser-link.ts`、`web/apps/web/src/agent/runtime/session-effects.ts`，以 coverage-scan 结果为准）。
- 左侧导航追加 profile 中 `regions.nav` 的包页面，路由 `/pack/:name/:component`，用隔离 iframe 显示（复用 `McpAppFrame` / `ResourceIframe` 的隔离做法），HTML 来自 `GET /api/packs/{name}/files/{path}`。
- iframe 桥（postMessage，按包和用户收窄）：`records.list(collection)`、`records.subscribe(collection)`、`session.openByTag(tag)`。
- 「我的百变」设置页：已装的包、启用开关、「恢复原版」。保留区（I4）在注册表里标记，外壳忽略对它们的隐藏。

## 6. 助手改造 BA

- 平台工具，走 lazy tool：
  - `pack_profile_read`：返回当前 profile 精简版和可操作的组件 ID 及说明。
  - `pack_layout_apply(ops)`：把布局操作写入该用户的 `user` 包 `my-layout`（不存在就建），生成新版本并启用；校验失败返回错误、不写入。
  - `pack_reset`：恢复原版。
- 内置技能 `customize-ba`（短 SKILL.md，控制在 Read 20000 字符阈值内）：什么时候用、先读 profile、区分「隐藏界面」与「去掉能力」（一期只支持前者；后者如实告知暂不支持）、改完用业务语言说明。

## 7. 小函数执行器 `packfn`

- Go 包，wazero 运行 QuickJS 的 WASM 构建（先评估现成的纯 Go 方案，例如基于 wazero 的 QuickJS 绑定；必须能离线构建，依赖许可证兼容）。
- 接口：`Run(ctx, src string, input json.RawMessage, limits) (json.RawMessage, error)`。函数约定：`export default function (input) { return {...} }` 或等价形式。
- 限制：单次默认 100ms、内存 32MB、无任何宿主能力（除可选的日志收集），模块编译一次复用，实例每次新建或从池中取用后丢弃。
- 触发器函数输入 `{event: {type, payload}}`，输出 `{match: bool, tag?: string, vars?: object, message?: string}`；`message` 是送进对话的文字，缺省由平台用事件内容生成。

## 8. 事件与路由

时序：

1. 入口：`POST /api/packs/{name}/events {type, payload, dedupe_key}`（登录用户；外部系统接入的 webhook 令牌往后放），以及包数据变化产生的内部事件。
2. 写入 `pack_event`（重复去重键直接返回已有结果）。
3. 对该包中 `on` 匹配的每个触发器运行 `packfn`。不匹配记 `skipped`。
4. 用 `tag` 查 `pack_route`：有就逐个对话投递；没有则按 `missing` 处理：`create` 新建对话并登记路由，`drop` 只记录。
5. 限额检查（I6）：当天叫醒次数、同标签连续事件轮数，超出记 `skipped` 及原因。
6. 投递：通过现有可靠输入通道把 `message` 送进对话，`busy: queue` 时排队（现有会话消息队列，见 `docs/specs/260910-session-message-queue/`）。输入带来源标记 `start_reason="pack-event"`，以及包名和事件 ID，用于来源卡片和计数。参照现有做法：后台任务唤醒 `background-completion`（`docs/specs/260922-background-wakeup/`）、群聊唤醒智能体（`server/src/blade_agent/server/chat_room_agents.py`）、定时任务（`server/src/blade_agent/server/scheduler.py`）。
7. 来源卡片：实时与历史投影一致（Go/Python/SDK 投影都要覆盖），沿用 `system_notification` 卡片的做法，新增一种 `notification_type`。

用户在该对话发言后，连续事件轮数清零。

## 9. 包数据

- REST 与助手工具共用一套校验：字段类型 `string/number/boolean/date/datetime`，未声明字段拒绝。
- 助手工具（lazy tool）：`pack_records_query(pack, collection, filter?)`、`pack_records_upsert(pack, collection, id?, data)`、`pack_records_delete(...)`；只对当前用户启用中的包可见。
- 写入后发 `pack:records_changed {pack, collection}` 给该用户的前端，并产生内部事件 `record:<collection>`（可作为触发器的 `on`）。

## 10. 测试与验证

- Go 单测：profile 计算（叠加、保留区、未知 ID、版本稳定）、packfn（返回、超时、内存、无宿主能力、性能）、路由（新建、已有、一对多、去重、排队、两种限额与清零）。
- 前端：注册表与自动弹出被隐藏组件忽略；profile 变化后刷新；生产构建冷启动和切页仍按需加载（I8）。
- 实时与历史：来源卡片两条路径一致。
- PostgreSQL 与 SQLite 都跑存储相关测试。
- 整体验收（任务 7）：真实 BA + 真实沙盒，演示 A、B 全流程，留截图与关键日志。

## 11. 一期不做

pack 自带 Skill 和 MCP；去掉助手能力（例如禁用浏览器工具）；组织、项目、对话层叠加；商店上架和分发；外部 webhook 令牌；事件合并成摘要、小模型预筛；来源展示、统计报表、审计日志；自动回退；内置 Web 以外的宿主（扩展、嵌入 SDK）显示包页面。
