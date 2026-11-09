# 工作台运行数据与 UI Mod 契约

本文是给自定义页面 / Mod 作者看的稳定契约。运行数据以 `server/runtime.ts` 的 `RuntimeItemView` 为准，前端只消费投影，不直接读 `org.sqlite`。

## 1. 数据层级

```text
blueprints（N 个工作台）
  └─ work_items（每个工作台自己的运行事项）
       ├─ work_item_events
       ├─ work_item_artifacts
       ├─ work_item_attention
       ├─ work_item_confirmations
       └─ workbench_task_agents
```

每个工作台有自己的 `definition.flow.stages`、`itemTypes`、`rules` 和 `confirmations`。不同工作台之间没有共享的阶段枚举。

## 2. 工作台定义

`blueprint.get` 返回的 `Blueprint`：

```ts
Blueprint {
  id: string
  name: string
  position: string
  version: number
  status: string
  visibility: 'private' | 'team' | 'organization'
  source: { authorId: string; description: string }
  capability: {
    itemTypes: { id: string; name: string; ... }[]
    rules: Rule[]
    skills: SkillRef[]
    connectors: ConnectorRef[]
    knowledge: KnowledgeRef[]
  }
  flow: {
    stages: Stage[]
    chains: DecisionChain[]
    confirmations: ConfirmationPoint[]
    triggerStageId?: string
  }
  assignees: { memberId: string; role: string }[]
}
```

`Stage` 的 UI 相关字段：

```ts
Stage {
  id: string
  name: string
  order: number
  agent: { actions: string[]; doneWhen: string }
  human?: { gate: string }
  counterparty?: { chainId: string; nodeId: string; need: 'contacted' | 'approved' }
  skills?: string[]
  exitTo?: string
}
```

## 3. 运行事项字段

### 数据库 `work_items`

```text
id              UUID
workbench_id    所属工作台
title           标题
source          外部 Webhook / 手工创建 / 示例数据
stage_id        当前阶段
completed_at    完成时间，null 表示进行中
issue_key       工作台内编号，如 OA-1
item_type       事项类型
assignee_id     负责人 member id，可空
priority        low / normal / high / urgent，可空
due_at          截止时间，可空
labels          JSON 字符串数组
payload         业务原始数据 JSON
created_by      reporter member id
created_at
updated_at
```

### `runtime.list` 返回的 `RuntimeItemView`

```ts
interface RuntimeItemView {
  id: string
  issueKey: string
  itemType: string
  title: string
  source: string
  content: string

  stageId: string
  stageName: string
  /** 当前阶段没有下一节点时为 true；本人确认/完成它会直接结单。按 exitTo 优先判定，不要用 order 自己推。 */
  isLastStage: boolean
  pending: {
    kind: 'self' | 'external' | 'agent'
    actor: string
    role?: string
    ruleId?: string
    chainId?: string
    nodeId?: string
    need?: 'contacted' | 'approved'
  }

  assigneeId: string | null
  reporterId: string
  priority: 'low' | 'normal' | 'high' | 'urgent' | null
  dueAt: string | null
  labels: string[]

  status: 'active' | 'completed'
  completedAt: string | null
  attention: RuntimeAttention | null
  agentSessionId: string | null
  agentStatus: string | null
  sessionUrl: string | null

  createdAt: string
  updatedAt: string
  events: {
    id: string
    type: string
    text: string
    createdAt: string
  }[]
}
```

`attention` 是 BA 发起 AskUserQuestion 后强制生成的待本人确认点：

```ts
interface RuntimeAttention {
  id: string
  question: string
  toolCallId: string | null
  questions: {
    question: string
    options: { label: string; description: string }[]
    multiSelect?: boolean
  }[]
  createdAt: string
}
```

## 4. 运行接口

所有 tRPC 接口需要登录，并校验工作台可见性。

| 接口 | 用途 |
|---|---|
| `runtime.list({ workbenchId })` | 当前工作台全部事项 |
| `runtime.create({ workbenchId, title, content })` | 手工新建 |
| `runtime.artifacts({ workbenchId, itemId })` | 产物 |
| `runtime.confirmationWebhook({ workbenchId, pointId, itemId })` | 当前任务的确认页/Webhook |
| `runtime.answerAttention({ workbenchId, itemId, toolCallId, selections, custom })` | 回答 BA 问题 |
| `runtime.continueAgent({ workbenchId, itemId, instruction? })` | 唤醒 BA 继续当前任务 |
| `runtime.updateItem({ workbenchId, itemId, itemType?, assigneeId?, priority?, dueAt?, labels? })` | 修改 Issue 核心字段 |
| `runtime.complete({ workbenchId, itemId })` | 标记完成 |
| `runtime.approve({ workbenchId, itemId })` | 本人确认 |
| `runtime.advance({ workbenchId, itemId })` | 助手在办阶段推进 |

外部系统接口：

```text
POST /api/workbench/:id/start/:token
POST /api/workbench/:id/confirmations/:pointId/:itemId/:token
GET  /api/workbench/:id/confirmation-index/:pointId/:token
```

确认索引返回该阶段所有任务的 `itemId / itemTitle / webhook / pageUrl / confirmed`。

## 5. UI Mod 契约

前端注册表：

```ts
// web/mods/types.ts
interface WorkbenchModProps {
  items: RuntimeItemView[]
  stages: StageView[]
  theme: string
  fontScale: string
  memberNames: Record<string, string>
  onOpen(itemId: string): void
}

interface WorkbenchMod {
  id: string
  name: string
  description: string
  themes: string[]
  fullPage?: boolean // true 时 Mod 自己渲染页面标题、统计和操作
  component: (props: WorkbenchModProps) => React.ReactNode
}
```

已实现的 Mod：

| id | 名称 | 说明 |
|---|---|---|
| `board` | 流程看板 | 按阶段分列 |
| `list` | 任务列表 | 表格化高密度展示 |
| `jira` | Issue 视图 | 按阶段分组，展示编号/类型/负责人/优先级/截止 |
| `text` | 文字表格 1号 | 等宽文本 + 高密度表格 |
| `text-2` | 文字表格 2号 | 账簿式全页表格 |
| `icons` | 图标聚集 | 按阶段分组的图标卡片 |
| `matrix` | 协同矩阵 | 负责人 × 阶段，展示每个责任方在各阶段的堆积 |
| `calendar` | 到期日历 | 按截止日做月历热力，并列出未排期任务 |
| `andon` | 异常安灯墙 | 只显示待确认、逾期和紧急任务 |
| `simple` | 极简清单 | 无主题的固定黑白 Excel 表格，全宽显示 |

注册入口：

```ts
// web/mods/index.ts
export const WORKBENCH_MODS: WorkbenchMod[] = [
  { id: 'board', name: '流程看板', description: '...', component: BoardMod },
  { id: 'list', name: '任务列表', description: '...', component: ListMod },
  { id: 'jira', name: 'Issue 视图', description: '...', component: JiraMod },
];
```

Mod 只读 `props`，通过 `onOpen` 打开事项详情；不要在 Mod 内直接请求数据库或 token。

所有有事项的运行页默认使用 `fullPage`：Mod 通过 `ModPageHeader` 渲染标题、统计和页面头部，主题覆盖整个内容区。页面头部有 `board/list/jira/text/icons/simple/matrix/calendar/andon` 等版式，标题字号和统计形态按 Mod 区分。页面右上角的视图切换、新建任务、查看流程由 WorkbenchOverview 统一浮层提供。Mod 变体通过独立 id 注册，例如 `text` 与 `text-2`。

## 5.1 工作台对话

运行页底部有一个工作台级 BA 对话输入框。它使用当前登录成员自己的 BA token，工具通过 `blade-rpc://workbench-chat-<workbenchId>-<memberId>` 暴露：

- `workbench_overview`：工作台阶段和未完成事项；
- `workbench_list_tasks`：按关键词/卡点筛选；
- `workbench_read_task`：读取单条任务、卡点和产物元数据；
- `workbench_update_task`：只改优先级、截止时间、标签；
- `workbench_confirm_own_task`：只确认 `pending.kind=self` 且分配给当前成员的事项；
- `workbench_set_view`：返回 UI 切换动作，由前端切到对应 Mod。

工具不暴露阶段推进、外部确认、负责人修改或结构编辑。外部确认点会直接拒绝，不能通过对话绕过。

## 6. 主题与字号契约

主题只负责**配色**，结构与布局由 Mod 自己负责。字号独立于主题，用户可以单独调整。

主题和字号在 `web/mods/themes.ts`：

```ts
interface ModTheme {
  id: string
  name: string
  description: string
  colors: {
    bg; surface; text; muted; border;
    primary; primarySoft; accent;
    head; hover;
    statusSelfBg; statusSelfText;
    statusExternalBg; statusExternalText;
    statusAgentBg; statusAgentText;
  };
}
```

主题是 Mod 自己的能力，不是所有 Mod 共用。每个 Mod 声明 `themes`；`themes: []` 表示这个 Mod 没有可选主题（例如极简清单）。

| Mod | 支持主题 |
|---|---|
| 流程看板 | Linear / Notion / Nord / Sunset / Forest |
| 任务列表 | GitHub / Solarized / Tokyo Night / Plum / Mint |
| Issue 视图 | Jira / Jira Dark |
| 文字表格 1号 | Terminal / Blueprint / Paper / Amber |
| 文字表格 2号 | Ledger / Ledger Dark |
| 图标聚集 | Aurora / Candy / Mono / Citrus / Lavender |
| 协同矩阵 | Linear / Mint / Plum / Jira Dark |
| 到期日历 | GitHub / Solarized / Citrus / Lavender |
| 异常安灯墙 | Terminal / Amber / Ember |
| 极简清单 | 无（固定样式） |

当前主题来自成熟产品/编辑器配色：

- `linear`：Linear 风格石墨灰 + 靛蓝
- `notion`：Notion 暖白纸感
- `github`：GitHub Primer 冷灰 + 蓝
- `jira`：Atlassian 深蓝
- `solarized`：Solarized Light
- `nord`：Nord 极夜蓝灰
- `tokyo-night`：Tokyo Night 深蓝紫
- `terminal`：终端绿黑
- `blueprint`：工程蓝图
- `paper`：纸张暖色
- `aurora`：极光青紫
- `candy`：柔和糖果色
- `mono`：黑白灰
- `cyber`：赛博霓虹
- `vapor`：紫粉蒸汽波
- `glass`：浅色玻璃
- `ledger`：账簿绿线米白
- `sunset` / `forest`：暖橙、森林绿
- `plum` / `mint`：灰紫、薄荷绿
- `jira-dark`：Atlassian 深色
- `amber`：琥珀终端
- `ledger-dark`：深色账簿
- `citrus` / `lavender`：橙黄、薰衣草
- `synthwave` / `ember`：霓虹紫粉、熔岩橙

字号：8 级，从 `xs` 到 `3xl`，通过右上角 `− / ＋` 逐级调整：

- `xs` 特小 11px
- `sm` 小 12px
- `md` 偏小 13px
- `base` 标准 14px
- `lg` 偏大 15px
- `xl` 大 16px
- `2xl` 特大 17.5px
- `3xl` 超大 19px

Mod 通过 `modSurfaceStyle(theme, fontScale)` 得到 CSS 变量：

```text
--mod-bg / --mod-surface / --mod-text / --mod-muted / --mod-border
--mod-primary / --mod-primary-soft / --mod-accent
--mod-status-self-bg / --mod-status-self-text
--mod-status-external-bg / --mod-status-external-text
--mod-status-agent-bg / --mod-status-agent-text
--mod-font-size / --mod-title-size / --mod-small-size / --mod-key-size
```

结构 CSS 只能使用这些变量，不写死颜色和字号。这样：

1. 新增主题只改 `MOD_THEMES` 的 colors；
2. 把主题 id 加进对应 Mod 的 `themes`；
3. 新增字号只改 `MOD_FONT_SCALES`；
4. 不动 Mod 结构、不新增数据库字段。

主题和字号会同时应用到整个 `.runtime-main` 页面级容器，不只是下方 Mod 区域；因此表头、统计、标题和看板会一起换配色。

主题选择按工作台保存在 localStorage，字号同样按工作台保存。整个运行页面右上角固定放置三个操作：方形视图选择器、新建任务、查看流程；全页 Mod 也共用这一组操作。弹出层中配色主题以方形色块直接放在各 Mod 标题右侧，切换 Mod 时只显示该 Mod 支持的主题。字号用 `− / ＋` 步进，可连续多级调整。无主题的 Mod 不显示主题选项。

## 7. 应用外壳主题

导航栏提供白色 / 黑色外壳切换，保存在 localStorage 的 `oa-app-theme`。它只影响应用外壳和页面基础变量，不覆盖 Mod 自己的配色主题。

## 8. 自定义页面 / Mod 开发约定

1. 先调用 `blueprint.get` 获取阶段和字段定义；
2. 再调用 `runtime.list` 获取事项；
3. 用 `RuntimeItemView` 投影构建 UI；
4. 使用 `runtime.updateItem` 修改 Issue 核心字段；
5. 写操作后 invalidate `runtime` 查询；
6. 不要把 Webhook URL、token、BA session token 写进 Mod；
7. 自定义视图配置应存为 JSON，不要执行用户提供的任意 JS/HTML。

## 9. 当前边界

- `labels` 目前是字符串数组，未做标签库；
- 评论和系统事件仍在同一个 `events` 列表；
- `dueAt` 没有日历提醒；
- 视图选择目前按工作台保存在浏览器 localStorage；
- 服务端尚没有 `workbench_views` 表，后续可把 Mod 配置持久化为工作台/用户级配置；
- Mod 是前端注册表，不是远程插件运行时。
