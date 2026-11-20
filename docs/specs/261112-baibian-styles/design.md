# 技术设计 · 百变BA 二期「风格」

需求见 [requirements.md](requirements.md)。不变量 I1–I8 见一期，S1–S6 见本期需求。命名可等价调整，不得改变不变量。设计基线：main `dfb6fde85`。

## 0. 命名

面向用户统一叫「风格」。代码里风格是一种 pack：`kind: "style"`。「最终清单」仍叫 profile。

## 1. 现状（代码依据）

- profile 由 `ba/internal/pack/profile.go` 的 `Resolve` 计算：原版 → 启用的包（`builtin` → `fixture` → `user`）→ `my-layout`。可组合区域只有 `nav` 和 `right`。
- 原版清单 `builtin/packs/original/pack.json` 由 `pack.New` 启动时读入；用户的包存 `pack_version` / `pack_install`。
- 前端：`web/apps/web/src/lib/nav-tabs.ts`（导航）、`agent/lib/right-tab-registry.tsx`（右侧栏）按 profile 渲染。右侧栏 9 个登记项都带 `available(ctx)`，多数只在特定场景出现。
- 「界面长什么样」另有五处各自为政：

| 机制 | 位置 | 存储 |
|---|---|---|
| 部署品牌与主题色 | `agent/api/public-config.ts`、`agent/theme/branding-theme.ts` | 公开配置 |
| 管理员导航配置 | `components/settings/NavConfigPanel.tsx`、`ba/internal/pack/navigation.go` | `user_preferences` 的 `__platform__` / `nav.runtime_config` |
| 深浅色 | `agent/stores/ui-store.ts` | 浏览器本地 |
| 显示模式（开发者/常规/精简） | `stores/render-mode-store.ts`，SDK `chat/runtime/environment.tsx` 消费 | 浏览器本地 + 地址参数 `render_mode` |
| 导航收进商店 | `agent/hooks/use-nav-store-group.ts` | `user_preferences` 的 `ui.nav_store_group` |

- **「关闭 todo」不是界面开关。** `ba/internal/server/user_preferences.go` 保存它时调用 `SetPreferenceWithToolSync` 同步隐藏 todo 工具，`server/deps.py` 的 `todo_preference_resolver` 也读它。它改变助手能力，按 S5 不并入风格，见第 7 节。
- 主题变量在 `web/packages/ui/src/styles/tokens.css`（约 70 个，`blade-theme-light` / `blade-theme-dark` 两套），`theme.css` 映射成 Tailwind 颜色、圆角、字体。`apps/web` 的组件里约有 800 处写死的色板类或十六进制色，`app.css` 与 `agent/style.css` 里有一批 `[data-theme="light"] .bg-zinc-…` 补丁。

## 2. 总体

```mermaid
flowchart LR
  ORIG[原版清单] --> RES[profile 计算]
  STYLE[当前风格：内置 style 包] --> RES
  TWEAK[该风格下的个人小改动] --> RES
  RES --> PROFILE["GET /api/profile"]
  PROFILE --> SHELL[外壳：导航 / 右侧栏 / 设置 / 输入框]
  PROFILE --> LOOK[外观：主题与显示细节]
  PROFILE --> LAND[落地页]
  PROFILE --> RUNNER[runner：hooks / persona / 触发器]
```

三件事都收敛到 profile：摆什么（区域）、长什么样（外观）、打开去哪（落地页）。前端不自行推断（I1）。

## 3. 风格清单

内置风格放 `builtin/packs/styles/<name>/pack.json`，随镜像交付，启动时与原版一起读入内存，不写 `pack_version`。在一期 `Manifest` 上增加：

```json
{
  "name": "clean",
  "kind": "style",
  "version": "1",
  "title": "清爽版",
  "summary": "只留下干活要用的",
  "preview": "preview.png",
  "appearance": {"theme": "default", "detail": "normal"},
  "landing": "",
  "layout": [
    {"op": "hide", "target": "nav.apps"},
    {"op": "move", "target": "composer.model", "region": "composer.more"}
  ]
}
```

- `kind: "style"` 只允许内置来源；`Parse` 对非内置包拒绝该字段。
- `appearance.theme`：`default` / `military` / `win98`；`appearance.detail`：`normal` / `lite`。
- `landing`：选中后根路径去哪。空表示首页；可为原版登记的页面 ID（如 `nav.group-chat`）或本风格的包页面组件 ID。只认 ID，不接受任意地址。
- 业务风格（案件台）照常带 `components`、`collections`、`triggers`、`persona`、`limits`，语义不变。
- 七个风格的名字：`clean`、`full`、`chat-only`、`case-desk`、`discussion-room`、`military`、`win98`。

## 4. 可组合区域扩展

清爽版需要收起设置分栏和输入框控件。不为它们另造机制，在原版清单里新增区域，沿用一期的布局操作：

| 区域 | 组件 ID | 消费方 |
|---|---|---|
| `nav`（已有） | 增 `nav.store`（商店分组，见第 7 节） | `lib/nav-tabs.ts` |
| `right`（已有） | 不变 | `agent/lib/right-tab-registry.tsx` |
| `settings` | `settings.style`、`settings.profile`、`settings.notify`、`settings.runtime`、`settings.env`、`settings.api-keys`、`settings.about` | `components/settings/SettingsDialog.tsx` |
| `settings.advanced` | 默认空；被移入的分栏在「高级」里折叠显示 | 同上 |
| `composer` | `composer.upload`、`composer.reference`、`composer.voice`、`composer.model`、`composer.mode`、`composer.workspace` | `components/home/HomeInput.tsx` 与会话内输入框 |
| `composer.more` | 默认空；被移入的控件收进「更多」菜单 | 同上 |
| `sidebar.badges` | `sidebar.version`、`sidebar.visits` | `components/layout/VersionBadge.tsx`、`SiteVisitsBadge.tsx` |

- `Resolve` 里「只允许 `nav` / `right`」的判断改为「原版清单里未标 `fixed` 的区域」。
- `settings.style` 与发送按钮标 `reserved`（S4）。现有偏好分栏拆成 `settings.notify`（通知）与并入风格的部分。
- 输入框控件在 SDK 的 `agent-react` 富输入里。按「聊天能力先进 SDK」的约定：SDK 增加「控件摆放」这一个宿主注入参数（哪些直接显示、哪些进更多），内置 Web 从 profile 传入；扩展和嵌入宿主不传则保持现状。
- 完整版 = 原版不加任何操作。清爽版的操作清单见第 9 节。

## 5. 当前风格的存储与计算

- 当前风格存 `user_preferences`，键 `style.current`，值为风格名。没有该行 = `clean`（新用户默认）。
- 接口（Go）：
  - `GET /api/styles`：内置风格列表（名字、标题、简介、预览图地址、是否当前）。
  - `POST /api/styles/{name}/select`：写 `style.current`，返回新 profile，并发 `profile:changed`。
  - `POST /api/styles/reset`：切到 `clean` 并清空 `clean` 的个人小改动（S4 逃生）。
  - `GET /api/styles/{name}/files/{path}`：预览图与包页面文件。
- `Resolve` 顺序改为：原版 → 当前风格 → `fixture` / `user` 包 → 当前风格的个人小改动。未选中的风格完全不参与，所以它的界面、hook、触发器、persona 都不生效（S1、I2）。
- profile 输出增加：

```json
{
  "style": {"name": "clean", "title": "清爽版"},
  "appearance": {"theme": "default", "detail": "normal"},
  "landing": {"component": "", "href": "/chat"},
  "regions": {"nav": [], "right": [], "settings": [], "settings.advanced": [], "composer": [], "composer.more": [], "sidebar.badges": []}
}
```

- 事件入口（`ba/internal/packevents`）判断「包是否启用」时，内置风格以「是否为该用户当前风格」为准；非当前风格的事件记 `skipped`，原因「风格未启用」（需求 1.4）。
- 包数据、路由表按包名保留，不随切换删除（S2）。
- 一期的 `pack_reset`、`/api/packs/reset` 语义改为调用 `styles/reset`；`/api/packs/{name}/enable|disable` 对 `fixture` / `user` 包保留，供开发导入使用，不出现在用户界面。

### 存量用户（S3）

- 迁移一次性为已存在的用户写入 `style.current = full`：`INSERT … SELECT … ON CONFLICT DO NOTHING`，只补缺口、不更新已有行，单条语句完成，避免多 worker 行级互锁。放在现有迁移链里执行；迁移归属（Go 建表还是 alembic）沿用一期 pack 表的做法，实现时以代码为准。
- 「已存在的用户」以用户表为准。迁移之后注册的用户没有该行，落到 `clean`。
- 验证必须在 PostgreSQL 上做（SQLite 测不出并发问题）。

## 6. 个人小改动

- 沿用一期的 `my-layout` 机制，但按风格分开：包名 `my-layout.<style>`，`Resolve` 只叠加当前风格那一个（需求 5.4）。
- 只允许 `hide` / `show`，目标必须是当前风格 profile 里存在、且未标 `reserved` 的组件（需求 5.3）。`ApplyLayout` 对用户来源拒绝 `add` / `move`。
- 例外：用户装的扩展包（`POST /api/packs`）可以对**自己声明的页面**做 `add` / `move` / `hide` / `show`，区域只能是 `nav`；对其它组件仍只能隐藏或恢复。`Parse` 要求扩展组件必须是导航页面，若连自己的页面也不能放进导航，扩展包就永远打不开（2026-11-16 讨论室扩展包验收时发现）。放进导航后它进入可调整列表，用户仍可在个人小改动里隐藏或恢复它。
- 平台工具 `pack_layout_apply` 的参数同步收窄为 `hide` / `show`；`pack_reset` 改为「恢复当前风格默认」，另增 `style_select` 不在本期（更换风格只在设置里做）。`customize-ba` 技能相应改写，保持在 Read 阈值内。
- 设置页的开关列表直接来自 profile：每个可隐藏组件一行，标题用清单里的 `title`。

## 7. 老开关收编

| 老开关 | 处理 | 存量迁移 |
|---|---|---|
| 导航收进商店（`ui.nav_store_group`） | 变成组件 `nav.store`：显示时技能、知识库、应用收进它，隐藏时平铺。完整版默认隐藏（与现默认一致），清爽版默认隐藏。偏好开关删除 | 值为 `true` 的用户，迁移时写入 `my-layout.full` 的 `show nav.store` |
| 显示模式（本地存储） | profile 的 `appearance.detail` 决定常规或精简；「高级」保留「开发者视图」开关 | 本地存的是 `lite` 时继续按精简显示，直到用户更换风格后清除；`developer` 映射为开发者视图开启 |
| 关闭 todo（`ui.hide_todo`） | **不收编**。它同步隐藏 todo 工具，属于助手能力（S5）。开关移到「高级」，文案改为说明它影响助手 | 无 |

显示细节的优先级：地址参数 `render_mode` > 开发者视图 > 本地遗留的 `lite` > profile。`render_mode` 行为不变（需求 4.3）。

精简显示目前会清空导航（`nav-tabs.ts` 的 `useNavTabs`）。改为由风格清单决定导航：纯聊天风格显式隐藏导航项，`detail: lite` 只管对话里显示多少细节。两者拆开后，地址参数 `render_mode=lite` 的嵌入场景仍需保持「无导航」，实现时保留该分支并注明原因。

## 8. 外观

- 根节点增加 `data-style-theme`，取值来自 profile 的 `appearance.theme`。深浅色仍由 `data-theme` 决定。
- `tokens.css` 为每个外观增加一组变量覆盖：`[data-style-theme="military"]`、`[data-style-theme="win98"]`。军旅风提供浅色和深色；Windows 98 风只提供浅色，选中时深浅色开关隐藏。
- 部署主题色（`branding-theme.ts`）只在 `theme: default` 时生效；外观风格下主色由风格决定。logo 与产品名不变（需求 8.5）。
- 字体放 `web/apps/web/public/fonts/`，随产品交付（S6）；Windows 98 风不使用有版权的系统字体，选用可再分发的像素感字体或系统无衬线字体栈，许可证记入第三方清单。
- Windows 98 风需要变量之外的结构样式（立体边框、标题栏）。做法：`packages/ui` 的基础组件（按钮、输入框、对话框、页签、菜单）增加少量语义变量（边框样式、标题栏背景），不在业务组件里写风格分支。未覆盖的组件按直角灰底降级，列入验收的已知差异。
- 写死颜色的清理范围只限主界面路径：外壳、侧栏、对话、输入框、右侧栏、设置、通用弹窗。调试页、管理后台、软件工厂工作台不在本期范围，外观风格下保持默认配色并在 PR 说明。
- 外观样式按风格拆成独立样式文件，选中时才加载（I8、需求 9.2）。
- 内置 Web 之外的宿主不设置 `data-style-theme`，不受影响（需求 8.4）。
- 包页面：`use-resource-iframe-bridge.ts` 现已向 iframe 传深浅色，增加传 `styleTheme`。

## 9. 各风格内容

| 风格 | 布局 | 外观 | 落地页 | 其它 |
|---|---|---|---|---|
| `full` | 无操作 | default / normal | 首页 | — |
| `clean` | 隐藏 `nav.apps`、`nav.factory`、`nav.group-chat`、`nav.store`；`settings.runtime`、`settings.env`、`settings.api-keys`、`settings.about` 移入 `settings.advanced`；`composer.model`、`composer.mode`、`composer.workspace` 移入 `composer.more`；隐藏 `sidebar.version`、`sidebar.visits`；右侧栏隐藏 `right.outline`、`right.phone` | default / normal | 首页 | — |
| `chat-only` | 在 `clean` 基础上隐藏全部导航项；右侧栏只留 `right.files` | default / lite | 首页 | — |
| `case-desk` | 在 `clean` 基础上增加案件台页面 | default / normal | 案件台页面 | 一期示例包转为内置风格，见下 |
| `discussion-room` | 在 `clean` 基础上显示 `nav.group-chat` 并置顶 | default / normal | `nav.group-chat` | 复用协同空间，见下 |
| `military` | 同 `clean` | military / normal | 首页 | — |
| `win98` | 同 `clean` | win98 / normal | 首页 | — |

风格之间不支持继承语法；「在 `clean` 基础上」指清单里重复同样的操作。七个清单有一个测试断言这种一致性，避免清爽版改了、其它风格漏改。

### 案件台

- 把 `tests/fixtures/packs/case-desk-lite` 的内容迁到 `builtin/packs/styles/case-desk/`；测试夹具保留一份最小包继续覆盖 `fixture` 路径。
- **模拟来函**（在包页面内）：
  - 「发一条」：调用现有事件入口投一条来函，走一期完整链路（小函数 → 标签路由 → 新建或复用对话 → 助手写入 → 页面刷新）。
  - 「连续模拟」：页面按固定间隔从包自带的样本集里轮流投递，覆盖多个案号，含同案后续来函（验证复用对话）和重复来函（验证去重）。循环在页面内运行，关页即停，不在服务端起定时器，避免无人值守时持续消耗。
  - 一期的每日叫醒上限和连续事件轮数上限照常生效（I6）；被跳过时页面显示原因。
  - 页面桥新增一个动作 `events.emit(type, payload, dedupe_key)`，只能向本包、当前用户投递。
  - 模拟产生的记录带 `simulated: true`，页面提供「清除模拟数据」。
- **消息接入地址**（一期列为不做的「外部 webhook 令牌」，本期做通用版）：
  - `POST /api/hooks/packs/{name}/events`，请求头带接入密钥；请求体与现有事件入口相同（`type`、`payload`、`dedupe_key`）。
  - 密钥按「用户 + 包」生成，只在生成时显示一次，服务端只存哈希；可重新生成，旧密钥立即失效。密钥决定事件归属的用户，请求体里不接受用户标识。
  - 该路径不走登录态，属于公开入口：必须进入 Go 入口路由的公开白名单并在 nginx 生成配置里登记（见 `ba/internal/server/README.md`）；校验失败统一返回 401，不透露是密钥错误还是风格未启用。
  - 进入后与登录入口共用同一条落库、去重、限额、投递路径，不另写一份。
  - 请求体大小上限沿用事件入口；按密钥做每分钟次数上限，超出返回 429。
  - 页面显示接入地址、密钥管理和一段可直接复制的调用示例。地址用部署的对外地址生成，不用回环地址。
- 本期不提供邮箱、飞书等现成对接；它们将来作为调用这个接入地址的来源接进来。

### 讨论室

- 复用现有协同空间（`pages/GroupChatPage.tsx`、`pages/group-chat/`、`server/.../chat_room_agents.py`、`260901-chat-rooms`），不新增群聊实现。
- 现状：协同空间自 #2689 起在产品里，近期仍有维护（#4165），助手经 runner 以 `start_reason="background"` 被叫醒；只是默认不在导航显示（`defaultVisible: false`），需管理员在导航配置里打开。
- 本期工作：`discussion-room` 清单显示并置顶 `nav.group-chat`、落地页指向它；任务 6 在 226 上完整走查建讨论、拉助手和同事、发言、助手回应。
- 已知遗留 #2691、#2692（通知补积压、消息事务、成员校验、@ 解析）。走查中凡是挡住需求 7.2 的缺陷在本期修；与本期场景无关的保持原 issue 跟踪。
- 协同空间是多人共享的，风格是个人的：选讨论室只改变「我」打开 BA 去哪，不影响其他成员的风格。

## 10. 前端

- SDK（`@blade-hq/agent-client`）：`PackProfile` 类型增加 `style`、`appearance`、`landing` 和新区域；增加 `client.styles.list()` / `select()` / `reset()`。
- 设置页：`PackSettingsPanel` 改为风格页——风格卡片（预览图、标题、简介、当前标记）、更换确认框、个人小改动开关列表、「恢复默认」「回到清爽版」。设置分栏顺序与分组来自 profile 的 `settings` / `settings.advanced`。
- 落地页：`RootRedirectRoute` 按 profile 的 `landing.href` 跳转。profile 未到达时按现状进首页，不为它阻塞挂载。
- 所有新增请求走 `BladeClient`。
- 用户文案一律业务语言；界面不出现「包」「清单」「组件」。

## 11. 覆盖面（按 coverage-scan）

| 改动 | 必查消费方 |
|---|---|
| 导航来源改为风格清单 | `UnifiedSidebar`、`StoreNavGroup`、手机端导航、`NavConfigPanel` 保存后的刷新 |
| 输入框控件摆放 | 首页输入框、会话内输入框、手机端输入框、扩展侧栏、嵌入 SDK（后两者不传参保持现状） |
| 显示细节来源 | `ChatHostProvider`、`CenterPanel`、`ChatRouteBridge`、`MobileChatPage`、`HomePage`、`use-skills.ts`、`studio/prod-agent/use-agent-form.ts`、SDK `environment.tsx` |
| 设置分栏 | `SettingsDialogHost` 的按分栏打开入口（`settings-dialog-store`）——被移入高级的分栏仍要能被定位打开 |
| 事件启用判断 | `packevents` 入口、消息接入地址、数据变化内部事件、runner 准备 hooks / persona |
| 新增公开入口 | Go 路由白名单、nginx 生成配置、`/api/internal` 阻断边界不受影响 |
| 外观 | 主界面、SDK 聊天组件、包页面 iframe、分享页与匿名会话页（应保持默认外观） |

## 12. 测试与验证

- Go 单测：风格选择后的计算顺序、未选中风格不生效、个人小改动按风格隔离、`add`/`move` 被拒、保留区、七个清单的一致性、事件在非当前风格下跳过、接入密钥的校验、轮换与归属。
- 存量迁移：PostgreSQL 上并发启动验证只写一次、已有行不变。
- 前端：设置分栏与输入框控件照清单摆放；被移入高级的分栏可被深链打开；显示细节优先级；落地页。
- 实时与历史：纯聊天风格下对话显示在实时与历史加载时一致。
- 生产构建：未选中的外观样式不在首屏请求里；冷缓存切换风格不出现整页白屏。
- 整体验收：226 真实环境七个风格逐一走查（需求 9）。

## 13. 交付组织

建议三个 PR，各自是可单独验收的用户价值，且风险面不同：

| PR | 内容 | 单独成 PR 的理由 |
|---|---|---|
| A 风格机制与清爽系 | 任务 1–4：风格选择、区域扩展、清爽版 / 完整版 / 纯聊天、个人小改动、老开关收编、存量迁移 | 含数据迁移和默认界面变更，需要能单独回滚 |
| B 业务风格 | 任务 5–6：案件台（含模拟来函与消息接入地址）、讨论室 | 触及事件主链路，新增一个公开入口 |
| C 外观风格 | 任务 7–8：外观机制、军旅风、Windows 98 风 | 改全局样式与 SDK 组件，回归面最大 |

任务 9（整体验收）在最后一个 PR 内完成。

## 14. 本期不做

见需求文档末节。另：不合并部署主题色与外观风格的配置入口；不清理调试页与管理后台的写死颜色。
