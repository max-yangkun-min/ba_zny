# 输入框「＋」菜单改版设计

设计基线：main `f3378c511`（2026-12-04）。原型：`~/Desktop/HTML/输入框菜单改版方案.html`（研发内部查看，不入库）。

## 1. 问题

输入框的「＋」里同时有三层、五类东西，概念互相重叠：

- 第一层：上传文件、上传文件夹、连接器、技能、更多选项、新建匿名对话。「新建匿名对话」并不是往输入框里加内容。
- 连接器面板（`ConnectorPanel`）：电脑、手机、连接器（飞书 / GitHub / 网易邮箱 / QQ 邮箱）、插件、外部账号。其中飞书、GitHub 出现两次。「连接器」既是入口名，又是面板里的分组名。顶部的「搜索连接器」实际会过滤全部五个分组。
- 更多选项：模式（规划开关、思考程度）、模型、后台任务、技能状态。最常用的模型要点三层才能换。
- 皮肤、单位或个人只要改动输入框控件，`hasCustomComposerPlacement` 就把「＋」换成一排平铺按钮再加「更多」。#4916 只修好了「个人只隐藏」这一种情况，单位快捷按钮仍然会撑开输入框。

## 2. 已定决策

| 编号 | 决策 |
| --- | --- |
| D1 | 输入框工具条只保留四样：「＋」、模型、语音、发送。工作空间仍在首页输入框下方。 |
| D2 | 「＋」菜单分三组：①添加文件 ›；②模式 ›、技能 ›、连接器 ›、设备 ›；③快捷操作（单位提供）。对话页在底部再加后台任务和本对话技能状态。 |
| D3 | 模型移到发送键旁边，思考程度并入模型下拉。 |
| D4 | 插件并入「连接器」，作为其中一组；搜索框改名为「搜索连接器和插件」，范围是服务和插件。 |
| D5 | 电脑、手机从连接器拆出来，成为「设备」。它们是这段对话允许智能体去操作的设备，叠加在沙盒之上（多选），不是「运行环境」：子菜单主体是「本次对话可以操作的设备」勾选列表，「添加设备…」在底部；仍放在「＋」里，不上工具条（2026-12-04 用户选定方案 A）。 |
| D6 | 删除「外部账号」分组，以及企业微信的提示词入口（`connection-prompts`、`?connect=` 路由处理）。企业微信以后要用，就做成正式连接器。 |
| D7 | 「新建匿名对话」移到侧栏「新建对话」旁的下拉菜单。 |
| D8 | 去掉平铺形态和「挪到更多」。皮肤和单位可以配置显隐及菜单内顺序，个人只能显示或隐藏。 |
| D9 | 旧的输入框布局数据不做兼容；单位管理员按新的开关重新勾选。旧数据只要求不报错、不阻断加载。 |
| D10 | 清爽版 = 完整版 + 默认关掉「设备」和「模式」。军旅风、Windows 98 风同清爽版。 |

## 3. 不变量

- **I1 输入框不被撑开**：无论皮肤、单位快捷按钮或个人设置如何，工具条最多只有「＋」、模型、语音、发送四样，输入区宽度不被挤占。
- **I2 一处实现**：首页（`HomeInput`）、对话页、手机端、软件工厂和浏览器扩展共用同一个 SDK「＋」菜单组件。显示判定不允许各写一份。
- **I3 隐藏不改变能力**：被隐藏的控件只是不显示，不影响发送参数。例如隐藏模型选择后，仍然使用用户上次选的模型或默认模型。
- **I4 宿主没提供就不显示**：设备分组需要宿主注入电脑和手机能力。浏览器扩展、嵌入式 SDK 没有注入时，「设备」不出现，也不报错。
- **I5 旧数据不阻断**：旧单位或个人布局里引用已删除组件或区域的操作，生成界面时跳过并记录 warning，不得返回错误、导致页面空白，也不得让单位设置无法保存。

## 4. 组件模型（BA pack）

`builtin/packs/original/pack.json` 中输入框相关的区域和组件重新定义如下：

| 区域 | 组件（顺序即默认顺序） | 说明 |
| --- | --- | --- |
| `composer` | `composer.files`、`composer.mode`、`composer.skills`、`composer.connectors`、`composer.devices` | 「＋」菜单第一、二组，可隐藏。皮肤和单位可在区域内排序 |
| `composer.toolbar` | `composer.model`、`composer.voice`、`composer.send`（reserved） | 发送键旁；模型和语音可以隐藏 |
| `composer.more` | 单位快捷操作（kind=action） | 继续沿用这个区域 id，界面上叫「快捷操作」。沿用是为了让已有的单位快捷按钮不改数据就能继续显示 |
| `home` | `composer.workspace` | 首页输入框下方 |

删除：`composer.upload`、`composer.reference`（由 files 和 skills 取代）、`composer.connectors` 区域及其中的 `composer.connector.plugins / computers / accounts`，以及 `connector_sections.go` 里「连接器弹层至少保留一个分区」的校验。

- 皮肤和单位可用 `move` 在菜单内排序。个人调整只接受 `show` 和 `hide`。跨区域移动输入框控件在校验阶段拒绝，因为组件的 `regions` 只声明一个区域。
- 清爽版、军旅风、Windows 98 的 `pack.json` 改为对 `composer.devices`、`composer.mode` 执行 `hide`，删除所有输入框 `move`。
- 个人可调整项（`Profile.adjustments`）与单位「隐藏入口」列表都从上表生成，不在前端另外维护清单。`unit-entry-visibility.ts` 中的 `connectorSections` 删除。

## 5. SDK 组件（agent-react）

新增 `ComposerAddMenu`（`web/packages/agent-react/src/rich-input/`），由它负责「＋」按钮和整个菜单：

```ts
interface ComposerMenuPlacement {
  /** composer 区域里可见的项，按顺序排列；undefined 表示全部默认显示 */
  items?: ComposerMenuItem[]   // "files" | "mode" | "skills" | "connectors" | "devices"
  toolbar?: { model: boolean; voice: boolean }
  actions?: ComposerAction[]   // 快捷操作，沿用现有 ComposerAction
}
```

- `ComposerPlacement`、`ComposerControls`、`hasCustomComposerPlacement`、`isComposerControlShown` 删除，由上面的类型取代。宿主 Web 的 `useComposerPlacement` 改为从 profile 生成 `ComposerMenuPlacement`。
- 各子菜单：
  - 添加文件：上传文件、上传文件夹、引用工作区文件（插入 `@`）。
  - 模式：直接执行 / 先规划再执行（`PlanningToggle` 改为二选一）。
  - 技能：`SkillActionMenu`，对话页和首页统一使用它，替换对话页现在的「选择技能」按钮（插入 `/`）。
  - 连接器：`ConnectorPanel` 只保留服务和插件两组。
  - 设备：由宿主注入的电脑和手机分区组成；宿主没注入时整项不显示（I4）。
- 模型：`ModelSelector` 放到工具条，下拉里加思考程度（`ReasoningModeSelect` 的选项）。
- `ChatInput` 和 `HomeInput` 都只渲染 `ComposerAddMenu` 和工具条，不再各自拼菜单。首页特有的待选插件、电脑排除、工作空间通过 props 和宿主服务传入。

## 6. 宿主 Web

- 侧栏「新建对话」改为带下拉的按钮，下拉里有「新建匿名对话」；首页菜单里删除 `CreateAnonymousSessionButton`。
- 单位设置（`NavConfigPanel`）：「输入框『更多』」改名为「输入框快捷操作」；隐藏入口列表改为显示第 4 节中的输入框组件。
- 删除 `ConnectorAccountsSection`、`connection-prompts.ts` 和 `ChatRouteBridge` 中 `?connect=` 的处理。

## 7. 消费方清单

| 消费方 | 位置 | 本次影响 |
| --- | --- | --- |
| 首页 | `apps/web/src/components/home/HomeInput.tsx` | 改用 `ComposerAddMenu` |
| 对话页 / 手机端 / 软件工厂 | `agent-react` `ChatInput`，经 `chat-host/chat-environment.tsx`、`MobileChatPage`、`SoftwareFactoryTemplateCenter` | 改用 `ComposerAddMenu` |
| 浏览器扩展 | `browser-extension/src/sidepanel/chat-surface.tsx` | 不传 placement，全部默认显示；没有设备能力时不显示设备（I4）。检查 Tailwind `@source` 是否覆盖新组件 |
| 嵌入式 SDK / `LightComposer` | `agent-react` | 共用「＋」菜单。「添加文件」包含上传文件和上传文件夹两项，工作区文件引用由富输入提供 |
| `LlmChat` | `agent-react` | 纯模型对话，没有 Blade 会话，不显示「＋」 |
| 单位设置、个人设置 | `NavConfigPanel`、`PackSettingsPanel`、`unit-entry-visibility.ts` | 列表来源改为新组件 |
| BA pack | `builtin/packs/*`、`ba/internal/pack/{profile,layout,connector_sections,admin_styles}.go` | 组件模型、校验、皮肤默认值 |

## 8. 不做什么

- 不迁移旧的输入框布局数据（D9）。
- 不新增连接器类型，企业微信的正式连接器另行立项。
- 不改连接器的授权流程，也不改插件启用的语义（首页待选、对话内立即启用都保持不变）。
- 不改工作空间选择器本身。

## 9. 任务拆分（一个 PR，每项一个 commit）

1. **组件模型**：改 pack 组件和区域、校验、皮肤默认值；补 Go 测试，覆盖旧数据跳过不报错（I5）。
2. **SDK「＋」菜单**：实现 `ComposerAddMenu`，模型移到工具条，`ChatInput` 和 `HomeInput` 接入，删除平铺相关代码；补 SDK 测试，覆盖 I1、I3、I4。依赖 1 提供的组件 id。
3. **连接器面板整理**：插件并入连接器，设备拆出，删除外部账号和企业微信提示词入口，搜索文案和范围同步改。依赖 2 的设备子菜单挂载点。
4. **侧栏匿名对话**：「新建对话」下拉，首页菜单移除匿名对话入口。
5. **定制界面与整体验收**：单位设置、个人设置列表改为新组件。在 78 上用真实浏览器验收下表的组合，扩展用侧栏实测。

## 10. 组合验收

| 场景 | 期望 |
| --- | --- |
| 完整版，首页和对话页 | 工具条为「＋」、模型、语音、发送；「＋」有添加文件、模式、技能、连接器、设备 |
| 清爽版 | 同上，但没有模式和设备；在个人设置里打开这两项后，与完整版一致 |
| 单位加两个快捷按钮，同时隐藏模型 | 快捷按钮出现在「＋」底部的「快捷操作」组；工具条只有「＋」、语音、发送；发送仍用默认模型（I1、I3） |
| 个人隐藏全部菜单项 | 「＋」不显示（首页仍保留匿名对话入口在侧栏）；不出现空菜单或孤立分隔线 |
| 连接器搜索「公文」 | 出现插件「公文校对」；搜索「飞书」出现飞书服务；无匹配时显示「没有匹配的连接器或插件」 |
| 浏览器扩展侧栏 | 有「＋」和新菜单，没有设备项，不报错（I4） |
| 旧单位数据含 `move composer.model → composer.more`、`hide composer.connector.accounts` | 页面正常加载，profile 带 warning；单位设置可以继续保存（I5） |
| 历史会话再次打开 | 输入框与新会话一致，发送和流式输出正常 |
