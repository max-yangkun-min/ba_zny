# 技术设计 · 百变BA 三期「单位定制」

需求见 [requirements.md](requirements.md)。设计基线：main `d412458f2`。2026-11-24 按 [discussion.md](discussion.md) 第 5 节重写：品牌留在 BO、去掉版本历史、风格拆成皮肤与小程序。

代码里的名字：包仍叫 pack，合成结果叫 profile；**皮肤沿用 `kind: style`、`/api/styles`、`default_style`、`locks.style`**，只改界面文案，避免一轮纯改名；小程序是新的 `kind: miniapp`。

## 1. 架构概览

```mermaid
flowchart LR
  subgraph 合成["服务端合成（ba/internal/pack）"]
    O[原版清单] --> U[单位底版<br/>入口 + 文案] --> S[皮肤<br/>隐藏/移动/外观] --> A[开放的小程序<br/>入口] --> M[个人小改动<br/>+ 关掉的小程序]
  end
  M --> Profile["profile（按成员）"]
  Profile --> Web[内置 Web 渲染]
  BO[BO 配置中心] --> PC["/api/config/public（不变）"] --> Web
```

- **profile**（`GET /api/profile`）：区域与组件、隐藏项、外观、文案表、小程序入口、警告。按成员计算。
- **品牌**：继续只由 `/api/config/public` 从 BO 读取，本期不合并任何单位数据（U3）。

## 2. 三种包与允许矩阵

`Parse(raw, files, trust Trust)` 三档信任（PR-A 已实现）：`builtin` 内置目录，`platform` 管理员安装，`user` 二期用户包（需求 8 下线后不再有来源使用，删除这一档）。

| 字段 | 单位底版 `unit` | 皮肤 `style` | 小程序 `miniapp` |
|---|---|---|---|
| `layout` 的 `hide` / `show` / `move` | ✓ | ✓ | 忽略 |
| `layout` 的 `set`（改名、图标）、`add` | ✓ | 忽略 | 忽略 |
| 组件 `link`、`action` | ✓ | 忽略 | 忽略 |
| 组件 `iframe` | 忽略 | 忽略 | ✓（`nav` 最多一个，`right` 最多一个） |
| `strings` | ✓ | 忽略 | 忽略 |
| `appearance`、`preview`、`summary` | — | ✓ | `summary`、`icon` |
| `persona`、`hooks`、`collections`、`triggers`、`limits` | — | 忽略 | ✓ |
| `default_style`、`locks`、`styles`、`miniapps` | ✓ | — | — |
| `landing` | 删除字段 | 删除字段 | 删除字段 |

- 「忽略」：上传时列入预览的「已忽略」清单（例如「包里给右侧『文件』改了名，小程序不能改动原有功能」），安装后不生效。清单格式错误、文件缺失、超过大小限制仍然拒绝。内置包遇到「忽略」项直接报错，保证内置包干净。
- 组件 ID 前缀规则不变：包内组件以「包名.」开头；单位底版是 `unit.`，另允许 `admin-link.<id>` 承接迁移来的旧外链（PR-B 已实现）。
- `assets/` 下 base64 图片的约定撤掉（只服务于品牌 Logo）。皮肤预览继续用文本 SVG；小程序页面里的图片用 `data:` 地址内联。`platform` 级大小上限保持 6 MiB。
- `landing` 从解析、合成、profile 和 Web 落地页跳转里删除。被隐藏页面的深链回到首页（沿用 PR-A 的修正）。

### 2.1 单位底版的形态

```json
{
  "name": "unit", "kind": "unit", "title": "单位设置",
  "layout": [
    { "op": "set", "target": "nav.factory", "title": "智能工厂", "icon": "factory" },
    { "op": "add", "region": "nav", "component": "unit.oa", "after": "nav.knowledge" },
    { "op": "add", "region": "composer.more", "component": "unit.polish" }
  ],
  "components": [
    { "id": "unit.oa", "kind": "link", "title": "办公系统", "icon": "link", "url": "https://oa.example.com", "regions": ["nav"] },
    { "id": "unit.polish", "kind": "action", "title": "润色公文", "icon": "sparkles", "action": "new_chat", "prompt": "请按公文规范润色下面这段文字：", "regions": ["composer.more"] }
  ],
  "locks": { "hidden": ["nav.store"], "style": false },
  "default_style": "clean",
  "styles": { "unavailable": ["win98"] },
  "miniapps": [ { "name": "case-desk", "open": true }, { "name": "todo", "open": false } ],
  "strings": { "factory.hero.badge": "", "factory.hero.title": "想做个什么应用？" }
}
```

- `miniapps` 的顺序就是左侧导航里小程序入口的顺序；未列出的已安装小程序视为不开放。
- `styles.unavailable` 不能包含 `default_style`。
- 单位底版不再有 `brand`、`persona`、`hooks`、`collections`、`triggers`（PR-A/B 里允许的要收回）。

### 2.2 小程序的形态

```json
{
  "name": "todo", "kind": "miniapp", "version": "1", "title": "待办助手", "icon": "check",
  "summary": "在聊天旁边列今天的要事，一键新建对话去办",
  "components": [
    { "id": "todo.panel", "kind": "iframe", "title": "待办助手", "entry": "ui/panel.html", "regions": ["right"] }
  ],
  "persona": "persona.md",
  "collections": [ { "name": "todos", "title": "待办", "fields": { "text": "string", "done": "boolean" } } ]
}
```

内置的案件台、圆桌讨论室从 `builtin/packs/styles/` 移到 `builtin/packs/miniapps/`，改为 `kind: miniapp`，去掉 `layout`、`appearance`、`landing`。讨论室留在皮肤里，只去掉 `landing`。

## 3. 存储

不改表结构。

| 数据 | 存放 |
|---|---|
| 单位底版 | `pack_install(__platform__, unit, source=unit)` + `pack_version` |
| 单位上传的皮肤 | `pack_install(__platform__, <name>, source=style)`（PR-A 的 `library` 改名） |
| 单位上传的小程序 | `pack_install(__platform__, <name>, source=miniapp)` |
| 暂停开关 | `pack_install(__platform__, unit).enabled` |
| 成员的皮肤选择、小改动 | 不变（`style.current`、`my-layout.<style>`） |
| 成员关掉的小程序 | `user_preferences(<user>, miniapp.hidden)`，JSON 名称数组 |
| 小程序业务数据 | 不变（按包名存）；移除小程序不删数据 |

- `pack_version` 继续保存不可变版本，用于 digest 和缓存；**不再暴露历史和回退**。保存时版本号由服务端递增。
- 只保留最近 20 个单位底版版本，旧版本在保存时顺手删除，防止表无限增长；不在启动期清理。

## 4. 合成

`resolve(user)` 的顺序（U2）：

1. **原版**。
2. **单位底版**（未暂停时）：`set` / `add` / `move` / `hide`；`locks.hidden` 记为「单位关掉」，后续各层对这些 ID 的 `show` / `add` / `move` 跳过并产生警告。
3. **皮肤**：选定规则——
   - 暂停时：成员的 `style.current` 若是内置皮肤则使用，否则清爽版。
   - `locks.style` 为真：使用 `default_style`，忽略 `style.current`（不删除，解除后恢复）。
   - 否则：`style.current` 存在、可用（内置或单位上传、不在 `styles.unavailable`）时使用；否则 `default_style`；再否则清爽版。
   - 皮肤只应用 `hide` / `show` / `move` 和外观；`show` 不能打开「单位关掉」的入口。
4. **小程序**（未暂停时）：按 `miniapps` 顺序取 `open: true` 且已安装、且不在成员 `miniapp.hidden` 里的小程序。导航页面加到 `nav` 区的小程序分组（排在原有入口后面），右侧页签加到 `right` 区末尾。
5. **个人小改动**：按当前皮肤的 `my-layout.<style>`，只能 `hide` / `show`；`show` 可以打开皮肤收起的入口，不能打开单位关掉的入口。

profile 新增 `miniapps: [{name, title, icon, nav?: componentId, right?: componentId, hidden_by_me}]`，供成员设置页和导航分组使用；`hidden_by_me` 的也返回，以便设置页显示开关。

### 4.1 人设、钩子与触发器的作用范围（U6）

二期按「当前风格」给成员的所有对话注入人设、运行钩子。改为按**对话归属**：

- 对话归属沿用 `pack_route`（`session.create` 无标签时生成本包私有标签，PR-C 已实现）。
- `pack_prepare.go` 构造会话上下文时，查该会话的归属小程序；该小程序对这个成员可用（未暂停、开放、未被成员关掉）时注入它的人设；否则不注入。普通对话没有任何小程序人设。
- `runner_hooks.go` 同理：只对归属于可用小程序的会话运行它的命令钩子。
- `packevents` 的触发器：对每个成员，只运行可用小程序的触发器；新建会话写入 `pack_route`，从而归属该小程序。
- 查询归属的结果按会话缓存，不在每轮工具调用时查库。

## 5. 接口

全部在 Go 网关实现，不经 Python。

### 5.1 管理员

| 方法与路径 | 作用 |
|---|---|
| `GET /api/admin/unit` | 表单状态（入口行、输入框「更多」、角标、文案、皮肤设置、小程序顺序与开放状态）、暂停状态、皮肤列表（来源、隐藏项、在用人数）、小程序列表（入口位置、人设标题、数据表、触发器、忽略项）、警告 |
| `PATCH /api/admin/unit` | 保存表单：按给定部分替换单位底版的对应字段，生成新版本，全员广播 |
| `POST /api/admin/unit/pause`、`/resume` | 暂停、恢复 |
| `GET /api/admin/unit/export` | 导出单位设置文件：`{format: "blade-unit/1", unit, styles: [{manifest, files}], miniapps: [{manifest, files}]}` |
| `POST /api/admin/unit/import?dry_run=1` | 返回将要变化的内容（入口、文案、皮肤、小程序各自的增删改）；不带 `dry_run` 时应用 |
| `POST /api/admin/styles?dry_run=1`、`POST /api/admin/styles` | 上传皮肤：预览（隐藏项、外观、忽略项）与安装 |
| `DELETE /api/admin/styles/{name}` | 移除单位上传的皮肤 |
| `POST /api/admin/miniapps?dry_run=1`、`POST /api/admin/miniapps` | 安装小程序：预览（入口、数据表、人设、触发器、钩子、忽略项）与安装；同名为更新 |
| `DELETE /api/admin/miniapps/{name}` | 移除小程序（数据保留） |

PR-A 的 `rollback`、版本历史列表、`/api/admin/library` 删除；`enable` / `disable` 改名为 `pause` / `resume`。

**权限单点（U5）**：`ba/internal/server/unit_auth.go` 的 `canManageUnit` 是所有上述写接口唯一的权限判断（PR-A 已实现），以后换 BO RBAC 只改它。

**通知**：任何单位层变化（保存、暂停、皮肤和小程序的增删）全员广播 `profile:changed {scope: "unit"}`（PR-A 已实现），客户端刷新 profile。

### 5.2 成员

| 方法与路径 | 作用 |
|---|---|
| `GET /api/styles` | 可选皮肤（内置 + 单位上传 − 不可选）；统一皮肤时只返回它并带 `locked: true` |
| `POST /api/styles/select`、`/reset` | 选择；`reset` 回到单位默认皮肤。统一皮肤时 `select` 返回 409 |
| `PUT /api/me/miniapps/{name}/hidden` | `{hidden: bool}`，写 `miniapp.hidden`，只广播给本人 |

### 5.3 二期用户包下线（需求 8，已确认）

删除 `POST /api/packs`、`/api/packs/{name}/enable|disable` 与 SDK `packs.save` / `enable` / `disable`；合成不再读 `source=user` 的安装；`/api/packs/{name}/records|events|sessions/by-tag|hook-key` 保持不变。存量用户包数据不删，只是不再生效。

## 6. 运营中心「单位定制」

| 区域 | 内容 |
|---|---|
| 顶部 | 标题、状态（生效中 / 已暂停）、「暂停全部单位定制」开关（打开前确认）、「交付工具」菜单（导出、导入） |
| 入口 | 左侧导航列表（拖动排序、改名、换图标、开关；内置入口改名后显示原名）、＋外链、＋快捷按钮；输入框「更多」的快捷按钮；侧栏角标（版本号、访问统计） |
| 文案 | 按页面分组的文案键：默认文字作占位、当前文字、可隐藏的给「隐藏这一行」；说明场景名称在 BO 修改 |
| 皮肤 | 默认 / 统一二选一 + 皮肤选择；皮肤列表（缩略图、来源、隐藏项、在用人数、「可选」开关、单位上传的可移除）；上传皮肤（先预览） |
| 小程序 | 列表（拖动排序、入口位置、助手身份、数据、自动触发、忽略项、「开放 / 不开放」、移除）；安装小程序（先预览） |
| 底部保存栏 | 未保存修改数、「放弃」、「保存并生效」；页签上的未保存标记 |

- 页签顺序：入口、文案、皮肤、小程序。每个页签有「恢复默认」。
- 运营中心侧栏在「单位定制」下方加「品牌与 Logo ↗」，新标签页打开 BO 统一配置中心（地址取现有 BO 公开地址）。原「导航配置」「访问统计展示」入口删除。
- 表单整体一次 `PATCH`；皮肤上传、小程序安装和移除是即时操作，不进保存栏。

## 7. 成员设置「皮肤」

| 区域 | 内容 |
|---|---|
| 皮肤卡片 | 可选皮肤；标「单位默认」「单位提供」「当前」；统一皮肤时只显示一张并有说明 |
| 我的小改动 | 分组：左侧导航、输入框、侧栏信息；列出单位开放的全部入口，开关状态 = 当前皮肤效果 + 个人小改动 |
| 单位开放的小程序 | 每个开放的小程序一行：图标、名称、入口位置、开关（写 `miniapp.hidden`） |
| 底部 | 「小改动只对当前皮肤生效」、「恢复默认」、「回到单位默认皮肤」（统一皮肤时隐藏） |

`customize-ba` 技能与 `pack_*` 平台工具同步：「风格」说法改为「皮肤」；可以帮成员关掉或打开某个小程序。

## 8. 入口：导航配置并入与外链、快捷按钮

PR-B 已实现，保留：

- Alembic 迁移把 `nav.runtime_config` 一次性转进单位底版（顺序 → `move`，隐藏 → `locks.hidden`，改名图标 → `set`，外链 → `link` 组件并保留 `admin-link.<id>`）；旧键改名为只读备份，降版时恢复；只在迁移进程执行。
- Python `admin_nav.py`、`nav_config.py`、`/api/config` 的 `navTabs` 和 Go `NavTabs` 下线；Web 从 profile 读名称、图标、外链。
- `link` 只放 `nav`、只新标签打开，地址规则沿用 `isValidLinkTabUrl`。`action` 支持 `new_chat`（`prompt`、`send`）、`open_tag`、`open`；放在 `nav`、`composer`、`composer.more`；`agent-react` 的 `ComposerPlacement.extra` 先进 SDK，内置 Web 注入。

本次调整：`link` / `action` / `set` 只允许出现在单位底版（矩阵见第 2 节）；访问统计开关并入「侧栏角标」，删掉 Python 侧原有开关的管理入口，取值改为读 profile 里 `sidebar.visits` 的显隐。

## 9. 文案表

PR-C 已实现，保留：原版清单登记 `strings` 与默认文字；Web `useCopy(key)`；可隐藏键给空字符串时不渲染。

本次调整：只有单位底版的 `strings` 生效；占位符 `{product_name}` 在界面上写作 `{产品名称}`，两者都接受。

## 10. 小程序页面

PR-C 已实现右侧面板包页面和 `PackFrame`，保留并调整：

- 小程序可以同时有 `nav` 和 `right` 两个页面，各自注册。
- 右侧页签在所有对话里出现（现状即如此），`blade:pack:context {session_id}` 只在对话归属本小程序时给出 ID。
- 左侧导航里小程序分组与原有入口之间有分隔；手机抽屉同样分组。
- 不开放、被成员关掉、暂停时，`/pack/<name>/...` 深链回到首页并提示「这个小程序当前不可用」。

## 11. 桥接的对话能力

PR-C 已实现，不变：`session.create`、`session.send`、`session.status`、`session.open`、`nav.open`；归属统一走 `pack_route`；发送走宿主注入的 `sessions` 适配器，内置 Web 用 `AgentSession.send`，满足 I1–I5；状态与最近回复从已有字段和历史投影读取，不新增 Python 调用。

## 12. 品牌

- 撤掉 PR-B 里的单位包 `brand`：`PublicConfigHandler` 不再合并单位数据，`AssetHandler` 的单位图片分支、运营中心「品牌」页签删除。
- 保留 PR-B 的修正：软件工厂、技能开发等场景名称一律读 BO 配置，不写死。
- 色系与皮肤外观的优先级（PR-B 已实现）：皮肤外观为 `military` / `win98` 时以皮肤为准，否则应用 BO 色系。

## 13. 覆盖面

按 `.claude/skills/coverage-scan/SKILL.md`：

| 维度 | 入口 |
|---|---|
| 组件渲染 | 桌面导航 `UnifiedSidebar`（含小程序分组）、手机抽屉 `MobileSessionDrawer`、设置对话框、右侧面板、输入框（内置 Web 与 SDK） |
| 皮肤选择 | 设置页皮肤列表、`select`、`reset`、平台工具 `pack_*`、`customize-ba` 技能、暂停与统一皮肤 |
| 小程序归属 | `pack_prepare.go`（人设）、`runner_hooks.go`（钩子）、`packevents`（触发器）、桥接 `session.*`、按标签打开 |
| 深链 | 单位关掉的入口、不可用的小程序页面、被移除的皮肤 |
| 品牌显示 | 只读 BO：首页、侧栏、手机标题、软件工厂与技能开发页头、浏览器标题与 Favicon |
| 存储 | SQLite 与 PostgreSQL；迁移只在迁移进程执行；版本修剪不在启动期 |

不在本期：浏览器扩展侧栏、SDK 嵌入方、PA 不渲染百变。

## 14. 安全

- 小程序可带命令钩子和触发器函数，会在成员的沙盒和执行链路里运行，但只作用于它自己的对话（U6）。由管理员安装，安装预览明确提示「包含会在成员沙盒中执行的命令」。
- 小程序页面的 CSP（`connect-src 'none'`、不允许 frame、只允许 `data:`/`blob:` 图片）和 `sandbox="allow-scripts"` 不因来源可信而放宽（U7）。
- 外链只新标签打开；不提供内嵌，理由见导航页签化 #2239。

## 15. 测试策略

- Go：允许矩阵与「忽略」清单；`resolve` 的五层顺序、单位关掉不可被打开、皮肤选定规则（暂停、统一、不可选、被移除）、小程序分组与成员关掉；人设和钩子只作用于归属对话；`PATCH` 局部替换；导出导入往返一致与 `dry_run` 差异；权限单点（非管理员 403）；版本修剪。
- 迁移：导航配置转单位底版，在 SQLite 与 226 临时 PostgreSQL 各跑一次。
- Web：入口、文案、皮肤、小程序四个页签与保存栏；成员皮肤页（统一皮肤、小改动打开皮肤收起的入口、关掉小程序）；导航小程序分组（桌面与手机）；输入框 `extra`（SDK 与内置 Web）；色系与皮肤外观优先级。
- 端到端（226）：两个账号同时在线，管理员改入口、文案、统一皮肤、开放小程序、暂停与恢复，成员不刷新看到变化；从小程序新建对话并发消息，确认消息进入 runner、刷新后历史一致（I1、I4），助手身份只在该对话生效；导出后在另一套环境导入。

## 16. PR 组织

沿用三个 PR，就地改造（各 PR 已有实现，见 tasks.md 的「改造」小节）：

| PR | 任务 | 可独立验收的结果 |
|---|---|---|
| A #4712 单位层与皮肤 | 1–3 | 单位底版合成、管理接口、暂停与导出导入、皮肤的默认/统一/可选/上传、成员皮肤页 |
| B #4716 入口与品牌 | 4–6 | 品牌只读 BO、导航并入「入口」、外链与快捷按钮、侧栏角标 |
| C #4715 文案与小程序 | 7–9 | 文案表、小程序安装与开放、左侧和右侧页面、人设范围、桥接对话能力、整体验收 |

B 基于 A，C 基于 B（三者线性叠加）。
