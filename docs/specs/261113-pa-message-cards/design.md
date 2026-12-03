# PA 对话卡片技术设计

基线 commit：`0432ed3c0f`（main）。范围：`apps/personal-agent`。需求见 [requirements.md](requirements.md)。

## 结论先行

新增一套**声明式卡片定义（schema）+ 服务端校验 + 前端受控渲染**，不引入 AI 生成的可执行视图代码。助手只能填写符合内置 schema 的数据，或用受限 schema 新建卡片类型。这样流式、历史、飞书文本投影三条路径能得到同一结果，也不需要第二套 QuickJS 执行边界。

## 为什么不复用 Mod 的生成代码路线

Mod 用 QuickJS 生成视图函数，因为整块工作界面需要任意布局与交互。卡片是**聊天流中的一小块固定外壳**，差异只在外壳内的字段与排列。用生成代码的代价：

- 每条消息要过一次解释器，消息列表是热路径（首屏 100 条）。
- 生成代码的输出是 HTML，前端必须走 iframe + CSP 隔离，在聊天流里嵌入 iframe 会破坏滚动、复制、无障碍和移动端布局。
- 卡片要传给飞书做文本投影，可执行视图无法可靠反推文本。

因此卡片走 schema。**用户自定义 = 组合受限的字段块，不是写代码**，这是本设计与 Mod 的关键区别，也是在需求确认阶段用户选定的方向。

## 数据模型

### 卡片定义（`card_types`）

```ts
interface CardDefinition {
  name: string;          // 业务名称，≤ 20 词
  description: string;   // 一句话说明：什么时候用
  trigger: string;       // 何时使用，写进提示词
  layout: CardLayout;    // 受限版式
  fields: CardField[];   // 字段表，引用于版式
  actions?: CardAction[];// 按钮，绑定要发回的文本
}
```

`CardLayout` 只允许五种预设骨架（与内置卡片一一对应）：

| layout | 用途 | 字段角色 |
| --- | --- | --- |
| `decision` | 要用户拍板 | `items[]`（标题 + 说明 + 可选建议） |
| `steps` | 进度 | `steps[]`（名称 + 状态 + 说明） |
| `table` | 清单 | `columns[]` + `rows[][]`，单元格可带状态标记 |
| `metrics` | 指标 | `items[]`（名称 + 主值 + 分母 + 分段） |
| `timeline` | 记录 | `entries[]`（时间 + 分类 + 文本） |

`CardField` 是「标题 + 类型 + 是否必填」，字段类型只有 `text` / `badge` / `number` / `link-less text`。这足以表达原型里所有对话卡片形态，同时让前端只有 5 个渲染组件而不是无限多。

### 版本与实例

```sql
CREATE TABLE card_types(
  id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  builtin TEXT,             -- 内置类型标识；用户自定义为 NULL
  revision INTEGER NOT NULL,
  definition TEXT NOT NULL, -- JSON CardDefinition
  enabled INTEGER NOT NULL DEFAULT 1,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE card_type_versions(
  card_type_id TEXT NOT NULL REFERENCES card_types(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL, definition TEXT NOT NULL, PRIMARY KEY(card_type_id,revision));
CREATE TABLE message_cards(
  message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  card_type_id TEXT NOT NULL,   -- 不设外键：删除类型后历史消息仍可渲染
  revision INTEGER NOT NULL,
  definition TEXT NOT NULL,     -- 发布时的定义快照
  data TEXT NOT NULL,           -- 已校验的卡片数据
  response TEXT);               -- 点击结果 {actionId,label,answersAt}
```

`message_cards` 存**定义快照**而不只是 `card_type_id + revision`：要求 3.5/3.6 与 6.3 都要求历史消息不受后续删除或改版影响；同时 `card_type_id` 无外键约束，类型删除后渲染不依赖行是否还在。

## 服务端

### 校验（`server/cards.ts`）

`validateCard(definition, data)` 对每个字段检查类型、长度、必需性、枚举；所有文本走统一长度上限（单字段 500 字符，整体 `data` ≤ 8000 字符 JSON）。校验失败**不抛给模型中断发布**，而是让 `send_user_message` 按需求 1.2 降级为文本并把原因写进工具返回值，模型能看到并自行修正。

### 工具

`send_user_message` 的 `messages[]` 与顶层都新增可选 `card`：

```ts
card: { type: string; data: unknown }  // type 为 CardDefinition.name 或 id
```

按 `id` 或 `name` 在**当前用户**的 `card_types` 中查找启用中的类型（内置类型按内置标识查找）。找到 → 校验 → 写入 `message_cards`。找不到/未启用/校验失败 → 仅写文本。

新增工具（仅 `main` 与 `worker` 可用，`assistant` 不给，理由见下文）：

- `card_capabilities(area)`：读取五种 layout 的精确数据契约，写卡片定义前必读。
- `card_list()`：列出全部卡片类型及启用状态。
- `card_save({requestId, id?, definition})`：新建或修改，`id` 省略即新建；修改时生成新 revision。
- `card_archive({requestId, id})`：停用/启用。内置卡片可以停用（只是一种默认形态，不用它不需要理由），但不能修改定义或删除；重置时重建为默认启用。
- `card_delete({requestId, id})`：删除自定义类型；内置类型拒绝。

`assistant` 角色不开放 `card_capabilities`/`card_save`：助理是用户为一次性工作起的独立对话，改全局卡片定义会让影响外溢到主会话，违反「助理不继承也不影响管家」的既有约定。`assistant` 仍可用已启用的卡片发布消息。

### 点击 → 用户输入

新增 tRPC `answerCard({messageId, actionId})`：

1. 校验登录身份、消息归属、`message_cards` 存在、`response` 为空。
2. 校验 `action.text.trim()` 非空。
3. 在**同一事务**中写 `response` 并调用现有 `queueUserInput`（与输入框发送同一入口），保证需求 2.4「同一卡片只产生一次输入」。
4. 会话已重置/消息已失效 → `NOT_FOUND`，前端提示卡片已失效。

不新增独立执行语义：点击就是发一段文本，复用 I1–I5 全部既有保证。

### 事件与重置

- 设置页的增删改经 `uiEvents.change()` 记录，助手通过已有的界面事件 Context 感知，与 Mod/规则一致。
- `store.reset(owner)` 的删除表清单加入 `card_types` / `card_type_versions`（`message_cards` 随 `messages` 级联）；内置类型的默认启用状态在下次读取时重建。

### 飞书与文本投影

`messageText()` 增加 `card` 参数，按 layout 输出带缩进和 `-` 的纯文本摘要（决策卡输出编号选项、表格输出列名与行、进度输出状态）。`insertMessage` 的飞书同步分支拿到的是 `messageText()` 的结果，因此**不渲染卡片结构**，符合需求 7.2。卡片不进入 `askUserQuestion`/`confirmation` 的专用同步分支。

## 前端

### 消息渲染

`shared/types.ts` 的 `UserMessage` 增加 `card?: MessageCard`。`App.tsx` 的消息分支在 `confirmation` / `askUserQuestion` 之后、普通气泡之前加一条：

```tsx
message.card ? <MessageCard messageId={message.id} card={message.card} /> : ...
```

`MessageCard` 按 `layout` 分发到 5 个展示组件，外壳统一（标题条 + 主体 + 动作条 + 已回执状态）。点击动作按钮调用 `answerCard`，成功后本地乐观置灰并显示「已发送」，随后由快照刷新收敛。

历史消息的 `response` 直接来自 `message_cards.response`，因此刷新后仍显示已选状态（需求 2.4 与历史一致）。

### 设置页

`SettingsPanel` 的 `sections` 增加 `['cards', '卡片', LayoutGrid]`，与现有分组并列；新增 `CardsPane`：

- 上半区：四类既有专用卡片，标注「系统卡片 · 不可停用」，只展示不操作。
- 下半区：内置 + 自定义卡片列表，带启用开关、编辑入口、删除（仅自定义）。
- 编辑入口的交互刻意做薄：**不在设置页做字段编辑器**，点「编辑」后在输入框里预填一句「卡片「XX」的说明改成……」，由助手改。这与 Mod「不让用户手工填参数」的约定一致，也避免在设置页再造一套表单编辑器。
- 所有写操作走 tRPC（`card_list` 对应的 `cards` query + `cardSetEnabled` / `cardDelete` mutation），带 `X-PA-Account` 与现有错误处理。

## 提示词

`solution/roles/main/AGENTS.md.j2` 与 `worker/AGENTS.md.j2` 的 `send_user_message` 段落增加一句：需要用户拍板、展示进度、清单或记录时优先用卡片；用前先 `card_list`，不要为了排版而滥用卡片。**不新增 Skill**：卡片的用法是工具契约本身，写进 Skill 只会重复。

## 测试策略

| 层 | 用例 |
| --- | --- |
| `tests/cards.test.ts` | 定义校验（类型/长度/必需/未知 layout）、版本递增、内置不可修改/删除但可停用、他人类型不可访问、重置清除自定义、默认启用状态重建 |
| `tests/cards-publish.test.ts` | `send_user_message` 带卡片写入、未启用降级为文本、数据非法降级为文本且不中断发布、幂等重试不重复写、卡片 + content 共存 |
| `tests/cards-answer.test.ts` | 点击写输入、重复点击拒绝、他人消息拒绝、会话已重置拒绝、空文本按钮不可点 |
| `tests/cards-browser.mjs` | 真实浏览器：五种卡片渲染、点击动作、刷新后已选状态、停用后新消息不再是卡片而历史仍是、设置页开关与删除 |
| 既有用例 | `messageText` 快照、飞书转发不出现结构、`send_user_message` 原参数回归 |

流式与历史一致性用 `snapshot` + `history` 双路径断言同一条消息的 `card` 字段完全相等。

## 安全考虑

- 卡片数据全部由服务端按 schema 校验后存入，前端只按 layout 渲染受控组件，**不注入 HTML**，因此不需要 iframe/CSP 隔离。
- 文本字段在前端走 React 文本节点，不做 `dangerouslySetInnerHTML`。
- `answerCard` 校验 owner，且点击产生的输入走既有 `queueUserInput`，不绕过任何既有身份与幂等检查。
- 无网络、无文件系统、无凭据进入卡片数据。

## 非目标

- 飞书/外部渠道渲染卡片结构。
- AI 生成可执行卡片视图代码（QuickJS）。
- 设置页的字段表单编辑器。
- 卡片内的数据绑定（读取 Mod 数据集、外部接口）。
- 卡片在活动详情、任务回执中的富渲染（只走 `messageText`）。
