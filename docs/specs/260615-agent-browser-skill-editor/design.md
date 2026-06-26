# 技术设计：Agent 浏览器控制 Skill Editor 闭环优化

## 架构概览

本次优化不新增专用“简历技能生成”接口，也不把简历 PDF 作为代码分支。整体方案是在现有浏览器控制链路上补齐两类通用能力：

1. **Agent 行为指南增强**：让 Agent 在用户明确要求操作浏览器时，能稳定使用 `blade browser` 完成通用网页操作；具体产品流程由对应产品指南承载。
2. **浏览器读数与错误语义增强**：让 `blade browser read/status` 面向复杂业务页面输出更适合 Agent 决策的信息，减少盲点、误点和过早宣布完成。

```mermaid
sequenceDiagram
    participant U as 用户
    participant A as Agent
    participant CLI as blade CLI
    participant S as Blade Server
    participant E as 浏览器插件
    participant W as Blade Web / Skill Editor

    U->>A: 控制浏览器创建、测试并发布技能
    A->>A: 读取 blade-cli 与 browser-control 指南
    A->>CLI: blade browser status
    CLI->>S: GET /api/browser/status
    S-->>CLI: 插件与绑定状态
    A->>CLI: blade browser open http://localhost:5927
    CLI->>S: POST /api/browser/command open
    S->>E: execute open
    E->>W: 打开并绑定页面
    A->>CLI: read / click / type / wait 循环
    A->>W: 进入 Skill Editor，创建技能
    A->>W: 在测试区运行样例输入
    A->>U: 发布前确认
    U-->>A: 确认发布
    A->>W: 点击发布并确认结果
    A-->>U: 汇报名称、测试结果、发布状态
```

## 设计原则

- **通用流程优先**：所有新增提示、代码和测试都围绕“浏览器内完成编辑器工作流”，不识别“简历”“PDF 简历”等固定关键词。
- **页面状态驱动**：Agent 每次点击、输入、跳转后都重新读取页面或截图，以当前页面状态决定下一步。
- **Skill Editor 为准**：用户要求在 Skill Editor 中完成时，最终保存、测试、发布都以页面和其背后的 `skill_data/` 为准，不把本地临时文件当成已完成。
- **发布前确认**：发布是正式动作，指南必须要求 Agent 在最终点击“确认发布”前征得用户确认。
- **业务语言**：面向用户的文案、技能内容和错误说明使用清晰中文业务语言，避免开发者术语。

## 现状与问题

### 现有能力

| 能力 | 当前位置 | 说明 |
|------|----------|------|
| 浏览器命令 | `cli/internal/cmd/browser.go` | 已支持 status/open/navigate/read/screenshot/click/type/key/scroll/wait |
| 浏览器通道 | `server/src/blade_agent/server/browser/` | WebSocket 插件连接、会话绑定、命令下发和状态查询 |
| 浏览器控制指南 | `core/builtin_skills/builtin/browser-control/SKILL.md` | 已有标准操作循环和错误处理 |
| Blade CLI 指南 | `core/builtin_skills/builtin/blade-cli/SKILL.md` | 已列出 `blade browser ...`，负责路由到通用浏览器控制指南 |
| Skill Editor 指南 | `host/src/blade_agent/host/solutions/builtin/skill_editor/skills/skill_editor_guide/SKILL.md` | 已说明 skill 编写规范、测试清单和发布读取 `skill_data/` |
| Skill Editor 页面 | `web/apps/web/src/pages/SkillCreatorPage.tsx` | 左侧有“技能定义 / SKILL 测试”，顶部有“发布”，弹窗有“确认发布” |
| 技能发布接口 | `server/src/blade_agent/server/routes/skill_data.py` | `/api/sessions/{session_id}/skill-publish`，发布前校验占位模板和元数据 |

### 主要缺口

1. `blade-cli` 指南只应负责把“控制浏览器”类需求路由到 `browser-control`，不应承载 Skill Editor 专项流程。
2. `browser-control` 指南强调通用网页操作，但缺少目标页隔离、复杂编辑器、多输入框和网页内 Agent 对话等通用策略。
3. 浏览器 `read` 当前主要返回 `pageContent` 文本，复杂页面中可能缺少页面标题、URL、控件角色、禁用状态、弹窗/标签页状态等决策信息。
4. CLI 的错误输出统一包装为“页面操作失败”，Agent 可恢复动作不够明确。
5. Skill Editor 页面已有测试和发布入口，但 Agent 需要更清晰的操作锚点和验收标准，避免只生成 `SKILL.md` 就停。

### 2026-06-22 继续优化：选择控件缺口

上一轮实现后，`read` 已能返回页面标题、URL、弹窗/iframe/交互元素数量、最近问题、可见选项等结构化信息；插件也已支持 iframe ref、复杂编辑器输入和错误 code 透传。但浏览器控制仍没有面向选择控件的一等动作，导致 Agent 面对下拉框时只能使用 `click`、`key ArrowDown`、`key Enter` 或坐标点击。

本轮调研了两个代表页面：

| 页面 | 结论 | 应对 |
|------|------|------|
| 定时任务弹窗 | 周期、日期、时间均为原生 `<select>`，适合直接用原生选择动作；但多个选择框缺少独立可访问名称 | 浏览器层新增 `select`；前端补 `aria-label` 区分“重复周期”“执行日期”“执行时间” |
| Skill Editor / Skill Test | 聊天输入框已写入 `aria-label` 与 `data-blade-input-label`；发布组织为原生 `<select>` 且已有 label | 新增 `select` 后可稳定选择组织；无需页面专用逻辑 |

结论：问题主要在浏览器控制层缺少通用 `select` 动作，以及 `read` 对表单选择语义的输出仍不够强。前端只做标准可访问语义补强，不写定时任务或 Skill Editor 的特化自动化路径。

## 总体方案

本期采用三层优化：

### 1. 指南层：明确通用层与产品层边界

更新以下内置 skill：

- `core/builtin_skills/builtin/blade-cli/SKILL.md`
- `core/builtin_skills/builtin/browser-control/SKILL.md`
- `host/src/blade_agent/host/solutions/builtin/skill_editor/skills/skill_editor_guide/SKILL.md`

目标是让 Agent 在看到“控制浏览器打开某个网页并完成任务”这类需求时，先形成通用浏览器控制循环；当目标网页属于某个产品工作流时，再读取该产品自己的指南。

```mermaid
flowchart TD
    A[识别用户要求浏览器或 Skill Editor 操作] --> B[读取 blade-cli 与 browser-control 指南]
    B --> C[status 检查插件和绑定]
    C --> D{是否已绑定目标页面}
    D -- 否 --> E[open localhost:5927]
    D -- 是但不是目标页 --> F[open 新目标页]
    D -- 是且地址正确 --> G[read 页面]
    E --> G
    F --> G
    G --> H[进入 Skill Editor]
    H --> I[按用户目标创建或修改技能]
    I --> J[保存并读取页面状态]
    J --> K[进入 SKILL 测试]
    K --> L[用样例输入测试]
    L --> M{测试是否通过}
    M -- 否 --> N[根据错误修正后重测]
    N --> K
    M -- 是 --> O[向用户确认发布]
    O --> P[执行发布]
    P --> Q[确认发布成功并汇报]
```

### 2. CLI / Server 层：增强浏览器状态与错误输出

在不改变命令形态的前提下，增强 `blade browser status/read` 和错误渲染：

- `status` 输出当前 URL、标题、插件实例、绑定状态，并在未绑定时给出下一步建议。
- `read` 支持插件返回结构化元数据时优先渲染，包括 URL、标题、可交互元素数量、是否有弹窗、当前焦点区域、是否截断。
- 操作错误保留 server 返回的 `code`（如 `no_bound_tab`、`stopped_by_user`、`command_timeout`、`element_not_found`），CLI 转成可恢复建议。
- 保持现有命令兼容：插件仍可只返回 `pageContent`，CLI 继续按旧方式输出。

### 3. 插件层：增强复杂页面可读性

在浏览器插件的 `read` 执行层增强输出，不改 REST/CLI 命令协议：

- 返回页面基本信息：`url`、`title`、`activeElement` 摘要。
- 对每个可交互元素补充：`ref`、可见文本、控件角色、是否 disabled、是否 expanded/selected、可访问名称、附近 label。
- 对弹窗、抽屉、iframe、tablist 等常见复杂区域做轻量标记。
- 截断时保留可交互元素优先，并在结果里带 `truncated: true` 与建议。

### 4. 选择控件层：新增 `blade browser select`

新增通用选择动作，不改变现有 `click/type/key/scroll` 语义：

```bash
blade browser select --ref ref_12 --option "每天"
blade browser select --ref ref_12 --value daily
blade browser select --ref ref_12 --index 0
```

参数规则：

| 参数 | 说明 |
|------|------|
| `--ref` | 必填，来自 `blade browser read` 的元素引用 |
| `--option` | 按可见文本、可访问文本或 value 的宽松匹配选择 |
| `--value` | 按 option value 精确匹配选择 |
| `--index` | 按候选顺序选择，作为兜底 |

`--option`、`--value`、`--index` 必须且只能提供一个。成功后 CLI 输出选择结果，并提示重新 `read` 或 `screenshot` 验证页面状态。

### 5. 高层表单动作层：新增 `fill` 与 `choose`

`type` 和 `click` 是低层动作，适合兜底；但在业务表单和多轮测试中，Agent 更需要“我已经填写了这个字段”“我已经选择了这个选项”的可验证语义。因此在 `select` 之后增加两个高层动作：

```bash
blade browser fill --ref ref_12 --text "张三"          # 清空并填写文本
blade browser fill --ref ref_12 --text "补充内容" --append

blade browser choose --ref ref_20                     # 选择某个已知 ref 的选项
blade browser choose --option "现代设计风"             # 在当前可见选项中按文本选择
blade browser choose --ref ref_18 --option "上海"      # 在某个容器内选择
```

设计定位：

| 动作 | 解决的问题 | 与现有命令关系 |
|------|------------|----------------|
| `fill` | 填入完整文本并验证是否进入控件 | 比 `type --clear` 更稳，失败时返回当前值和原因 |
| `choose` | 选择 radio/checkbox/卡片/ARIA option/可见选项 | 比 `click` 更语义化，动作后验证 checked/selected/pressed |
| `select` | 设置下拉框或组合框值 | 专门处理 `<select>` 和 combobox |

优先级建议：

1. `select`：优先实现，直接解决原生下拉框和发布组织问题。
2. `fill`：第二优先级，主要把现有 `type --clear` 的复杂编辑器路径封装成可验证动作。
3. `choose`：第三优先级，覆盖网页内 Agent 问题选项、单选/复选、卡片式选项和常见 ARIA option。
4. `read --iframe` / `read --ref`：与上述动作配套，用于复杂 iframe 或局部区域调试。

#### fill 设计

文件：`cli/internal/cmd/browser.go`、`browser-extension/background.js`

`fill` 参数：

| 参数 | 说明 |
|------|------|
| `--ref` | 必填，目标输入控件或输入容器 |
| `--text` | 必填，要填入的完整文本 |
| `--append` | 可选，不清空原值，追加文本 |

插件侧复用并强化现有 `executeType` 的目标查找能力：

- 支持 `input`、`textarea`、`contenteditable`、`.ProseMirror`。
- ref 指向外层容器时，向内查找可填写目标。
- 默认清空原内容；`--append` 时追加。
- 派发 `input` / `change`，对 contenteditable 使用 CDP `Input.insertText`。
- 填写后读取目标当前文本或 value，返回 `filled_text_preview`。

失败返回：

```json
{
  "error": "目标不是可填写输入框",
  "code": "not_fillable"
}
```

#### choose 设计

文件：`cli/internal/cmd/browser.go`、`browser-extension/background.js`

`choose` 参数：

| 参数 | 说明 |
|------|------|
| `--ref` | 可选，直接选择该选项；也可作为容器范围 |
| `--option` | 可选，按可见文本/可访问名称匹配 |

至少提供 `--ref` 或 `--option`。当两者都提供时，`--ref` 作为搜索范围；如果 ref 本身就是可选项，则直接选择该 ref。

候选识别：

- 原生 `input[type=radio]` / `input[type=checkbox]` 及其 label。
- `role="radio"`、`role="checkbox"`、`role="option"`、`aria-checked`、`aria-selected`。
- `button`、`label`、卡片式控件中具有明确文本且可点击的元素。

验证策略：

- checkbox/radio：检查 `checked` 或 `aria-checked`。
- option：检查 `selected` / `aria-selected`，或确认点击后触发器/区域文本变化。
- 普通卡片按钮：至少确认点击后页面仍可用，并返回 `method: "click_choice"`；如果可检测 `aria-pressed` 则验证它。

失败时返回候选摘要，避免 Agent 盲点：

```json
{
  "error": "找到多个匹配选项：现代",
  "code": "ambiguous_option",
  "available_options": ["现代设计风", "现代商务风"]
}
```

### 6. 局部读取层：新增 read scope

当前插件已经默认 `allFrames: true`，并把 iframe 内 ref 重写为 `frame_<id>:ref_<n>`，但 CLI 没有 `--iframe` 或 `--ref` 读取局部区域的参数。因此长页面或 iframe 较多时，Agent 只能拉全量输出。

建议新增：

```bash
blade browser read --iframe frame_18 --filter all --max-chars 30000
blade browser read --ref frame_18:ref_3 --filter all
blade browser read --ref ref_12 --filter all
```

实现要点：

- CLI 将 `--iframe` 传为 `frameId`，将 `--ref` 传为 `refId`。
- 插件 `executeReadPage` 如果收到 `frameId`，只对目标 frame 执行脚本。
- 如果收到 iframe ref，例如 `frame_18:ref_3`，解析成 `{frameIds:[18], refId:"ref_3"}`。
- 未传参数时保持现有全页面 + allFrames 读取行为。

这项不阻塞 `select/fill/choose`，但会显著改善调试复杂 iframe 页面时的 token 噪声。

## 详细设计

### Blade CLI skill 更新

文件：`core/builtin_skills/builtin/blade-cli/SKILL.md`

新增通用 `blade browser` 小节，放在 `blade browser ...` 命令说明之后或 `blade skill` 前，内容包括：

- 触发条件：
  - 用户说“控制我的浏览器”“打开网页操作”“在某个已登录网页里帮我填/点/查”。
  - 用户明确要求在页面中完成，即使文件系统可直接修改，也优先走页面。
- 必读顺序：
  - 先读 `browser-control`。
- 标准闭环：
  - `status`
  - `open <url>` 或使用用户手动指派页面
  - `read` / `screenshot`
  - 页面操作
  - 操作后重新感知
  - 发布前确认
  - 读取页面确认结果
- 重要约束：
  - 页面操作后必须重新感知。
  - 发布、覆盖、删除前必须向用户确认。
  - 不要把本地临时文件当成网页已保存或已发布内容。

### browser-control skill 更新

文件：`core/builtin_skills/builtin/browser-control/SKILL.md`

新增三个通用小节：

1. “目标页面隔离”
   - 用户给出目标 URL 时优先 `open <url>` 新开被控页。
   - 不默认复用 `status` 中的无关绑定页。
   - 不跳转用户正在聊天、阅读或工作的当前页面。
   - 确认 URL、标题和页面内容后再继续操作。

2. “复杂页面策略”
   - 页面内操作应优先用 `read --filter interactive`，看不到编辑器内容或布局关系时使用截图。
   - 编辑器、弹窗、标签页、发布确认等操作后必须 `wait` + `read`。
   - 如果 `read` 只看到部分页面，使用滚动、截图或更大 `--max-chars`。
   - 优先点击带明确文字的按钮、标签页和菜单项。
   - ref 失效时不要复用旧 ref。
   - 同一按钮重复点击前先确认页面是否已进入加载或成功状态。
   - 弹窗出现后，后续操作以弹窗内元素为优先目标。

3. “和网页内 Agent 或多轮表单对话时”
   - 每轮先读取当前最新问题，只回答当前问题。
   - 多输入框按可访问名称、placeholder、附近标题、`context`、`region` 和当前问题选择。
   - 区分实时生成状态和历史状态残留，避免抢答或无限等待。

### Skill Editor guide 更新

文件：`host/src/blade_agent/host/solutions/builtin/skill_editor/skills/skill_editor_guide/SKILL.md`

补充“测试与发布”要求：

- 创建或修改技能后，应主动切换到 `SKILL 测试`，用代表性样例验证。
- 测试必须验证输出要求，而不只是确认对话能回复。
- 如果用户要求发布，测试通过后再进入发布流程。
- 发布前应提醒用户确认组织和发布动作。
- 发布成功后汇报技能名称、用途、测试输入摘要、产物要求和发布状态。

这部分仍是 Skill Editor 内部智能体指南，不绑定简历场景。

### CLI 错误语义增强

文件：`cli/internal/cmd/browser.go`

当前 `browserCommandResp` 只有：

```go
type browserCommandResp struct {
    OK    bool           `json:"ok"`
    Data  map[string]any `json:"data"`
    Error string         `json:"error"`
}
```

设计新增可选字段：

```go
type browserCommandResp struct {
    OK    bool           `json:"ok"`
    Data  map[string]any `json:"data"`
    Error string         `json:"error"`
    Code  string         `json:"code"`
}
```

`runBrowserCommand` 在 `!resp.OK` 时按 `Code` 映射建议：

| code | Agent 建议 |
|------|------------|
| `extension_offline` | 请用户连接浏览器插件，停止操作 |
| `no_bound_tab` | 使用 `blade browser open <url>` 绑定页面 |
| `stopped_by_user` | 用户已收回控制，不重试 |
| `tab_closed` | 页面已关闭，可重新 open |
| `binding_changed` | 绑定已变化，重新 status/read |
| `command_timeout` | 等待后 screenshot/read 判断页面状态 |
| `element_not_found` | ref 失效，重新 read |

如果 server 暂未返回 `code`，保持旧行为，只输出 `Error`。

### read 输出增强

文件：

- `cli/internal/cmd/browser.go`
- `browser-extension/background.js`
- `browser-extension/accessibility-tree.js`

插件 `read` 结果兼容两种结构：

```json
{
  "pageContent": "[ref_1] button 发布\n...",
  "url": "http://localhost:5927/...",
  "title": "Blade Agent",
  "summary": {
    "interactive_count": 42,
    "has_dialog": true,
    "has_iframe": false,
    "active_region": "发布技能"
  },
  "truncated": false,
  "hint": "页面有弹窗，优先操作弹窗内元素。"
}
```

CLI 渲染策略：

1. 如果有 `url/title/summary`，先输出 3 到 6 行页面摘要。
2. 输出 `pageContent`。
3. 如果 `truncated` 为 true，追加提示：增大 `--max-chars`、使用截图或先操作可见区域。

示例输出：

```text
页面：Blade Agent
地址：http://localhost:5927/skill-creator/...
状态：检测到弹窗；可交互元素 18 个

[ref_1] button 取消
[ref_2] select 组织
[ref_3] button 确认发布 disabled

提示：页面有弹窗，优先操作弹窗内元素。
```

选择控件继续增强为：

```text
combobox "执行时间" value="08:00" [ref_21] options=48 context="新建定时任务 / 周期"
 option "00:00" value="00:00"
 option "08:00" value="08:00" (selected)
```

实现要点：

- `getLabel` 增加包裹 `<label>` 识别。
- 原生 `<select>` 行输出当前可见值、实际 value 和候选数量。
- option 行保留 selected、disabled、value 信息。
- 展开的自绘 listbox/menu option 保留 selected、checked、disabled 状态。

### select 执行设计

文件：`browser-extension/background.js`

新增 `executeSelect(tabId, args)`，分三层执行。

#### 原生 select 路径

当目标元素是 `HTMLSelectElement`：

1. 收集候选的 `text`、`value`、`index`、`disabled`、`selected`。
2. 按 `--value`、`--index` 或 `--option` 匹配。
3. 设置 `selectedIndex` / `value`。
4. 派发 `input` 和 `change` 事件，`bubbles: true`。
5. 返回：

```json
{
  "success": true,
  "method": "native_select",
  "previous": "每周",
  "selected": "每天",
  "value": "daily"
}
```

#### 自绘选择路径

当目标元素不是原生 `<select>`：

1. 判断是否像选择控件：
   - role 为 `combobox` / `listbox` / `button`
   - 有 `aria-haspopup="listbox"` 或 `aria-controls`
   - 有 `aria-expanded`
   - class / data 属性体现常见选择器语义，如 `select`、`combobox`、`dropdown`
2. 点击触发器打开候选列表。
3. 等待短时间让弹层渲染。
4. 优先使用 `aria-controls` / `aria-owns` 指向的容器查找候选。
5. 兜底查找可见 `[role="option"]`、`[role="menuitem"]`、`[data-radix-collection-item]`、`.ant-select-item-option`、`.rc-select-item-option`、`.select__option`。
6. 按 `--option` 或 `--index` 匹配并点击目标选项。

失败时返回：

```json
{
  "error": "找不到选项：每天",
  "code": "option_not_found",
  "available_options": ["每周", "每月", "一次性"]
}
```

如果目标不是可选择控件，返回 `not_selectable`。自绘路径是通用启发式，不写页面路径、组件名或业务特例。

### server 错误透传

文件：`server/src/blade_agent/server/browser/routes.py`

当 `BrowserChannelError` 映射为 HTTP 错误时，响应体应包含：

```json
{
  "detail": {
    "code": "no_bound_tab",
    "message": "当前会话没有绑定的浏览器页面。先用 open 打开新页面..."
  }
}
```

如果当前 client 层只能读取错误字符串，CLI 先做兼容；设计阶段不要求改全局 REST client，只要求 browser 命令能尽量保留 code。

### Skill Editor 页面可操作性增强

文件：`web/apps/web/src/pages/SkillCreatorPage.tsx`

现有页面文字已经包含“发布”“技能定义”“SKILL 测试”“确认发布”。为了让浏览器插件读数更稳定，建议做轻量增强：

- 给关键按钮和标签页补 `aria-label` 或更明确的可见文字：
  - `发布`
  - `技能定义`
  - `SKILL 测试`
  - `确认发布`
  - `选择组织`
- 发布弹窗的成功/失败提示使用稳定文本，便于 Agent 判断：
  - `发布成功: <skill_id>`
  - `发布失败: <reason>`
- 不新增专用自动化按钮，不绕过用户确认。

这部分是辅助增强，不是核心依赖。即使不改页面，指南和 `read` 增强也应能完成主要流程。

### 定时任务页面可访问语义增强

文件：`web/apps/web/src/pages/ScheduledTasksPage.tsx`

新增浏览器控制能力后，定时任务页面仍应补齐标准表单语义，让任何辅助技术都能准确读出控件含义：

- 标题输入框：`aria-label="定时任务标题"`。
- SchedulePicker：
  - 周期选择：`aria-label="重复周期"`。
  - 周执行日：`aria-label="每周执行日"`。
  - 月执行日：`aria-label="每月执行日"`。
  - 时间选择：`aria-label="执行时间"`。
- 过期日期 checkbox：`aria-label="设置过期日期"`。
- 过期日期输入框：`aria-label="过期日期"`。
- 提示词文本框：`aria-label="任务提示词"`。
- 跳过确认 switch：`aria-label="跳过确认"`。
- 模型输入框：`aria-label="任务模型"`。

这些是通用可访问性补强，不作为浏览器控制专用分支。

## 端到端验收设计

以需求中的简历 PDF 技能作为验收样例，但验收脚本结构保持通用。

### 前置条件

- 后端通过 `uv run uvicorn blade_agent.server.app:create_app --factory --port 8020` 启动。
- 前端通过 `cd web && pnpm dev` 启动，用户浏览器可访问 `http://localhost:5927`。
- 浏览器插件已安装并连接当前用户 API key。
- 当前会话可使用 `blade browser`。

### 样例任务

用户给 Agent 的任务：

> 控制我的浏览器打开 localhost:5927，在 Skill Editor 中生成一个技能。技能内容是引导用户生成简历，产出 PDF 格式。生成后在 Skill Editor 中测试，并最终发布。

### 样例测试输入

```text
基本信息：
姓名：李明
手机号：13800000000
邮箱：liming@example.com
所在城市：上海
目标岗位：产品经理
教育经历：2018-2022，华东财经大学，工商管理，本科
工作经历：2022-2026，某企业服务公司，产品经理，负责合同审批和报表产品
项目经历：上线销售线索看板，使周报整理时间减少 50%
技能特长：需求分析、数据分析、跨部门沟通、原型设计
期望风格：简洁、正式、一页纸优先
```

### 多字段对话测试设计

本轮发现一个新的失败模式：被测试技能询问“姓名、手机号、邮箱、所在城市”时，测试 Agent 只回复“张三”；后续页面询问城市时，Agent 又误以为正在询问项目经历。

这个问题通常不是浏览器输入框定位问题。定位已经能找到 Skill Test 输入框，说明浏览器控制链路基本可用。根因更可能是两类叠加：

1. **被测试 skill 的对话状态设计不够结构化**：没有清晰定义信息分组、字段清单、已收集字段、缺失字段和下一步条件，导致用户只回答一个字段后，skill 可能跳阶段或把字段归错类。
2. **测试 Agent 的回复策略过于简短**：面对页面一次询问多个字段时，只回答了第一个字段，没有按当前问题提供完整样例。

设计上需要同时约束 skill 和测试流程：

- Skill 写作指南应要求多字段收集使用“分组 + 字段清单 + 缺失项追问”的结构。
- Skill 的问题文案应明确当前分组，例如“基本信息”。
- Skill 应接受用户一次性提供多个字段，也应能处理用户只提供部分字段。
- 测试 Agent 在 Skill Test 中看到多字段问题时，应按页面当前字段一次性提供完整样例，不要只给一个值。
- 如果测试中发生字段错位或阶段跳转，应视为测试失败，回到 Skill Editor 修正 skill。

推荐问题与回答格式：

```text
问题：我们先从基本信息开始，请告诉我：姓名、手机号、邮箱、所在城市。

测试回答：
姓名：李明
手机号：13800000000
邮箱：liming@example.com
所在城市：上海
```

被测试 skill 的推荐状态规则：

```text
当前阶段：基本信息
必填字段：姓名、手机号、邮箱、所在城市
已收集字段：从用户上一条回复解析
下一步：如果基本信息仍缺字段，只追问缺失字段；全部齐全后再进入求职目标或经历收集。
```

### 通过标准

- Agent 打开或导航到 `http://localhost:5927`。
- Agent 进入 Skill Editor 页面。
- 技能内容满足 Skill Editor 校验，包含有效 frontmatter、`何时使用`、`执行流程` 和 Mermaid flowchart。
- Agent 切换到 `SKILL 测试`，用样例信息运行。
- 测试结果可证明最终产物要求为 PDF，最好能看到 PDF 文件产物；如果底层 PDF 工具不可用，必须看到技能对 PDF 产出路径和失败补救的明确说明，并记录为环境限制。
- Agent 在发布前请求用户确认。
- 用户确认后，页面显示发布成功或接口返回 `skill_id`。

## 测试策略

### 文档和指南测试

- 人工 review 三个 skill 文档，确认：
  - 触发条件清晰。
  - Skill Editor 闭环完整。
  - 发布前确认明确。
  - 没有简历关键词特判式表述。
  - 多字段信息收集有分组、字段清单、缺失字段追问和阶段切换规则。

### CLI 单元测试

文件：`cli/internal/cmd/browser_test.go`

新增用例：

- `read` 渲染包含 `url/title/summary/truncated/hint` 的结构化结果。
- `read` 兼容旧的 `pageContent` 单字段结果。
- 操作失败时，如果响应含 `code`，输出对应恢复建议。
- `element_not_found` 提示重新 `read`。
- `stopped_by_user` 提示停止重试。
- `select --ref --option` 发送 `action=select` 和正确 args。
- `select` 缺少 `--ref` 返回输入错误。
- `select` 同时传多个匹配参数返回输入错误。
- `option_not_found` 错误包含恢复建议。

运行：

```bash
cd cli && make test
```

### server 单元测试

如调整错误体，补充：

- `BrowserChannelError` 响应包含稳定 `code` 和 `message`。
- 旧客户端仍能看到可读错误文本。

运行：

```bash
uv run pytest server/tests host/tests tests
```

实际文件范围按现有测试目录确认后收敛。

### 前端检查

如果只补 `aria-label` 和文案：

```bash
cd web && pnpm typecheck
cd web && pnpm lint
```

### 手工端到端验证

按“端到端验收设计”执行一次真实浏览器流程，并记录：

- 插件状态。
- 最终 Skill Editor 页面 URL。
- 技能名称。
- 测试输入摘要。
- PDF 产物或 PDF 生成状态。
- 多字段基本信息问题是否一次性回答完整，且被测试 skill 是否正确解析姓名、手机号、邮箱、所在城市。
- 发布组织和返回的 `skill_id`。
- 若失败，记录最后成功阶段和错误提示。

## 安全考虑

- 浏览器控制仍只作用于当前会话绑定页面，不扩大到用户其它标签页。
- 发布动作必须由 Agent 在最终点击前向用户确认。
- API key 不进入页面脚本，继续只由插件和 server 通信使用。
- `read` 输出页面内容时不额外抓取隐藏敏感字段；只输出可见文本和可交互元素摘要。
- 当用户停止控制或关闭页面时，Agent 不应反复重试。

## 兼容性与迁移

- `blade browser` 命令名称和参数不变。
- `read` 结果结构增强为向后兼容：没有新字段时按旧渲染。
- server 错误体如果暂时无法被 CLI client 完整解析，CLI 保持旧错误文案。
- Skill Editor 页面只做可访问性和文案增强，不改变主要布局。
- 内置 skill 文档更新会随后端内置 skill 铺设机制同步到会话沙盒。

## 风险与缓解

| 风险 | 影响 | 缓解 |
|------|------|------|
| Skill Editor 页面结构变化导致指南过期 | Agent 找入口失败 | 指南描述通用策略，不依赖固定 ref；页面保留稳定可见文字 |
| 浏览器插件 read 对复杂编辑器仍不完整 | Agent 无法准确操作 | 要求 read 后可截图补充，并优先输出交互元素 |
| 发布环境缺少 registry 或权限 | 无法发布 | 错误语义区分权限、网络、内容校验，最终汇报阻塞原因 |
| PDF 生成依赖在测试会话不可用 | 验收不稳定 | 验收允许记录环境限制，但技能必须明确 PDF 输出要求和失败补救 |
| Agent 跳过用户确认直接发布 | 正式技能库被误更新 | 产品指南强调发布前确认，browser-control 强调正式动作前确认 |

## 实施顺序

1. 更新 `blade-cli` skill，加入通用浏览器控制决策指南。
2. 更新 `browser-control` skill，加入目标页隔离、复杂页面、多输入框和多轮网页对话策略。
3. 更新 `skill_editor_guide`，强化测试和发布要求。
4. 增强 CLI `browserCommandResp` 和错误建议渲染。
5. 增强 `read` 渲染，兼容结构化页面摘要。
6. 视插件现状增强 `read` 数据来源。
7. 视需要给 Skill Editor 关键控件补 `aria-label`。
8. 补 CLI / server / 前端检查。
9. 执行简历 PDF 技能端到端手工验收。
10. 新增 `blade browser select`，优先覆盖原生 `<select>`。
11. 增加通用自绘选择控件兜底。
12. 增强 `read` 选择控件语义。
13. 补齐定时任务表单的通用可访问语义。
14. 对定时任务选择周期/时间、Skill Editor 发布组织执行手工验收。
15. 补充 Skill Editor 指南和验收流程，要求测试多字段收集、字段归类和缺失字段追问。
16. 在 `select` 稳定后新增 `fill`，替代需要验证的 `type --clear` 场景。
17. 新增 `choose`，覆盖单选、复选、卡片选项和网页内 Agent 可见选项。
18. 新增 `read --iframe` / `read --ref`，降低复杂页面局部读取成本。

## 非目标

- 不新增“自动创建简历技能”的专用 API。
- 不绕过 Skill Editor 页面直接调用发布接口完成用户要求的浏览器流程。
- 不支持无用户确认的正式发布。
- 不在本期重构 Skill Editor 产品架构。
- 不实现浏览器插件的多标签页并发控制。
- 不为定时任务或 Skill Editor 编写专用浏览器自动化分支。
