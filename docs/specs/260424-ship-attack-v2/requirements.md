# 需求文档

## 简介

ship-attack 在 260420-optimize-ship-attack 完成首轮交互优化后，暴露出一批模型层面的问题：页面绑定单一 skill 导致入口割裂、中间栏仍由 skill 的静态 snapshot 预渲染、阶段/步骤同时平铺信息密度过高、session 命名缺乏结构、引用粒度过粗。本次 v2 对 ship-attack 的交互模型进行一次较大的重构：

- ship-attack 从"按 skill 绑定的独立页面"（URL 形如 `/ship-attack?skill=xxx`）改为"**通用页面**（URL 为 `/ship-attack`）"，首次进入三栏为空骨架，skill 由用户在对话窗中触发（斜杠 `/` 或 LLM 通过 function calling 自主调用）。
- 中间栏从"skill 预定义 stages 静态渲染"改为"**完全基于 agent 运行态动态涨出**"，不同 session 按各自绑定的 skill 独立渲染。
- 阶段栏从"阶段+步骤两行同显"改为"只显示阶段徽章，点击展开对应阶段的步骤下拉"。
- session 名字基础化：用户手动新建的 session 以其"绑定 skill 名"作为名字；时间格式统一为年月日时分秒。
- 卡片引用从"整卡 content_snapshot"改为"结论"与"每个关键输出文件"两类细粒度引用。

本 spec **不处理**的内容（保持当前实现不动）：

- 并行相关交互改造：继续使用现有的"方案拟制 / 并行拟制"按钮入口与 `ParallelLaunchButton.tsx` / `ParallelLaunchDialog.tsx` 实现；不下沉到 AskUserQuestion，不修复 AskUserQuestion 弹卡 bug，不新增 `parallel: true` 字段。**这部分改造见独立 spec `260424-ship-attack-parallel/`。**
- whatif 重跑机制（mark_deprecated / branch_tip / DEPRECATED_PREFIX 等）。
- 全屏对话视图的对话、输入、附件逻辑（仅阶段栏下拉行为与卡片引用按钮跟随 v2 同步更新）。
- 左栏对话窗与成果表的整体布局（仅成果表条目的名字/时间展示跟随 v2 更新）。
- skill 的意图识别机制本身（复用 LLM 自带的 function calling 能力，不新做独立识别模块）。
- 历史 session 的命名迁移与数据回填（新 UI 下能正常加载旧 intent 文本即可）。

## 需求

### 需求 1 - 阶段栏改为点击下拉展开步骤

**用户故事：** 作为非技术用户，我希望默认只看到扁平的阶段概览，需要看某个阶段的细节时再展开步骤，以便在方案概览与执行细节之间自由切换而不被信息淹没。

#### 验收标准

1. 当打开 ship-attack 任意 session 时，中间栏阶段区域应该只显示一行阶段徽章，不应该显示任何步骤 pill。
2. 当用户点击某个阶段徽章时，该阶段徽章**正下方**应该出现步骤下拉列表，展示该阶段包含的所有步骤（使用步骤的现有 label/状态信息）。
3. 当一个阶段已展开、用户点击另一个阶段徽章时，原阶段应该自动收起，新阶段展开。同一时刻最多只有一个阶段处于展开状态。
4. 当一个阶段已展开、用户再次点击同一个阶段徽章时，该阶段应该收起，所有阶段都回到未展开状态。
5. 当 session 首次加载或切换 session 时，所有阶段应该默认收起，包括当前正在执行的阶段。
6. 当 ship-attack 处于全屏视图时，阶段栏的行为应该与三栏视图完全一致（默认收起、点击展开、单开单收）。
7. 当某个 session 的运行态事件里只涉及单级步骤（没有任何 stage 事件、只有 step 事件）时，中间栏应该回退到单级 `HorizontalStepBar` 展示，不出现空的阶段徽章行。

### 需求 2 - 中间栏步骤渲染收敛为"只渲染运行态实际涉及的步骤"

**用户故事：** 作为 skill 使用者，我希望中间栏只显示 agent 实际跑到的步骤，而不再被 skill 预定义里那些还没被 PLAN.yaml 覆盖的"未规划空位"预先占满屏幕；同时我希望两级阶段徽章继续作为对 skill 整体流程的导航，让我一眼看清本 skill 将走几个阶段。

#### 现状与本需求的取舍

现状见 design.md 的"Context / 现状"小节：阶段徽章与步骤清单都来自 skill frontmatter 的 `stages[].steps[]` 快照（固化到 `.blade/primary-skill.json`），运行状态来自 PLAN.yaml 的 Task 数组。PLAN.yaml 本身没有 stage 概念，stage 只存在于 frontmatter。因此"彻底抛弃 frontmatter"会同时丢掉"两级阶段分组"这一能力；本需求选择只收敛"步骤渲染策略"，不动"阶段分组的来源"。

#### 验收标准

1. 当一个新 session 刚创建、PLAN.yaml 尚未产生任何 Task（即 Task 数组为空）时，中间栏应该不渲染任何步骤 pill；阶段徽章按第 3 条处理。
2. 当 PLAN.yaml 的 Task 数组随 agent 执行涨出后，中间栏渲染的步骤 pill 应该**只包含** Task 数组实际出现过的顶级 stepNumber（即 `task.number.split(".")[0]` 所对应的步骤）；frontmatter 声明了但 Task 数组未覆盖的步骤**不**预先渲染占位 pill。
3. 当 skill frontmatter 声明了 `stages[]` 时，阶段徽章仍然按 frontmatter 的 `stages` 数组渲染（提供"本 skill 将经历几个阶段"的导航），**不**随运行态变化而增删；当 frontmatter 未声明 `stages` 时，中间栏退化为单级步骤栏（无阶段徽章行）。
4. 当每个阶段徽章计算其聚合状态（pending / in_progress / done / failed）时，聚合范围应该**只包括该阶段下已经在 Task 数组中出现过的步骤**，不包括 frontmatter 声明但 Task 数组尚未覆盖的步骤；如果某阶段下的步骤在 Task 数组里一个都还没出现过，该阶段徽章聚合为 pending。
5. 当同一步骤在 Task 数组中随 PlanProgressTracker 的更新而反复被改写时（例如 status 从 `pending` → `in_progress` → `done`），前端应该以**最新收到的 task:updated 事件**中的 Task 为准，原地更新该 step pill 的展示，不得新增重复 pill。
6. 当中间栏渲染步骤的**顺序**时，应该按 `task.number` 解析出的顶级 stepNumber 升序排列，与 frontmatter 中 `stages[].steps[].n` 的顺序对齐；step pill 在哪个阶段徽章下分组，按 frontmatter 的 `stages[].steps[].n ↔ stepNumber` 映射决定。
7. 当不同 session 使用不同 skill 时，各自中间栏渲染的阶段与步骤结构应该互相独立，切换 session 时中间栏必须按目标 session 的 primary-skill snapshot + Task 数组重新渲染。
8. 当代码中存在"以 frontmatter `stages[].steps[]` 为骨架、预先渲染全部 step pill（含 pending 占位）"的逻辑时，这些预渲染占位的路径应该被删除或改为"仅当该 step 已出现在 Task 数组中时才渲染"。阶段徽章的渲染与分组仍允许读取 frontmatter。
9. 当本次收敛完成后，skill frontmatter 的 `stages` 字段本身保持不动，继续作为 skill 作者给 agent 的"作战蓝图"参考、被 LLM prompt 读取；ship-attack 前端也继续读取它用于**阶段徽章**渲染与分组归属，但不再用它预渲染步骤 pill。
10. 当历史 session 重新加载（REST 拉取 session detail + 最终 Task 数组）时，中间栏应该与流式渲染产生一致的结构——阶段徽章列表相同、步骤 pill 集合与运行状态一致，遵循项目 CLAUDE.md 中"流式/历史一致性"约定。

### 需求 3 - Session 命名与时间格式

**用户故事：** 作为 ship-attack 用户，我希望 session 名字直接反映它所绑定的 skill，时间精确到秒，以便在成果表里快速辨识每个 session 对应什么任务。

#### 验收标准

1. 当用户手动新建一个 session 并在对话窗中首次触发某个 skill 时，该 session 的名字应该自动设置为该 skill 的显示名（例如 `需求分析`）。
2. 当 session 的绑定 skill 按需求 5 确定之后，session 名字在生命周期内保持为该 skill 名，不再因后续对话内容、后续调用的其他 skill、或非 parallel 的 AskUserQuestion 回答而改变。
3. 当 session 时间在 UI 中展示时，格式应该统一为 `YYYY-MM-DD HH:mm:ss`（年月日时分秒），替代现有的 `HH:mm` 格式。
4. 当历史 session（v2 上线前已创建的 session）在成果表中展示时，名字应该显示其原始 intent 值、时间按新格式展示；不做数据迁移、不做兼容改写。
5. 当并行拟制（保留现有实现）创建的子 session 在成果表中展示时，其名字由并行拟制的现有逻辑决定（例如维度 + 序号），本 spec 不改动该命名规则；时间格式统一按第 3 条渲染。

### 需求 4 - 卡片引用改为结论与关键输出文件两类

**用户故事：** 作为输出稿的撰写者，我希望能在中间栏卡片上精确引用"某步骤的结论"或"某个具体输出文件"，以便在后续对话中给 agent 的引用粒度和我的意图一致，不再被大段 content_snapshot 稀释。

#### 验收标准

1. 当 v2 上线时，卡片头部原有的"整张卡片引用（content_snapshot）"按钮应该被删除，不再作为引用入口。
2. 当一张步骤卡片存在 summary（结论）文案时，summary 文案旁边应该出现一个"引用结论"按钮。
3. 当用户点击"引用结论"按钮时，系统应该直接将该步骤的结论作为引用入选当前输入框的引用 chip 区，无需额外预览或编辑步骤。
4. 当一张步骤卡片在"关键输出"区域列出 N 个文件时，每个文件旁边都应该有独立的引用按钮。
5. 当用户点击某个文件旁的引用按钮时，系统应该将该文件（至少包含路径/文件名，具体 payload 与现有引用协议保持一致）作为引用入选当前输入框的引用 chip 区。
6. 当引用 chip 显示在输入框上方时，chip 应该能清晰区分"结论"引用与"文件"引用（例如通过标签、图标或文案前缀），使用户事后可区分两者。
7. 当全屏视图显示同一张卡片时，"引用结论"与"每个文件的引用按钮"行为应该与三栏视图保持完全一致。
8. 当现有的引用 store（`quote-store.ts`）仍被使用时，其数据结构应该扩展或复用以承载"结论 / 文件"两种引用类型，不新增并行的独立 store。

### 需求 5 - ship-attack 入口形态与 session-skill 绑定

**用户故事：** 作为用户，我希望打开 ship-attack 页面时看到的是一个通用工作区，而不是一个绑死某个 skill 的页面；我创建的每个 session 都固定绑在它第一次触发的那个 skill 上，这样成果表和中间栏的语义才稳定可信。

#### 验收标准

1. 当用户打开 `/ship-attack` 页面时，URL 不应该携带 `?skill=xxx` 查询参数；页面不应该因某个全局"当前 skill"状态变化而改变自身渲染。
2. 当代码中存在读取 `?skill=xxx` 查询参数用于决定 ship-attack 渲染或数据拉取的逻辑时，这些读取应该被删除。
3. 当 ship-attack 页面首次加载、且没有选中任何 session 时，左栏成果表应该展示该用户所有 ship-attack session（不按 skill 过滤、不按 skill 分组），三栏的中间栏与右栏显示"选择或创建一个会话"的空态。
4. 当用户从成果表创建新 session 时，应该立即进入该 session 的三栏视图：中间栏与右栏重置为空骨架（无阶段徽章、无卡片），左栏是空对话窗；整个过程不弹任何 skill 选择 dialog，用户在对话窗中通过 `/` 斜杠或自然语言触发第一个 skill。
5. 当用户在空对话窗中首次触发某个 skill（通过 `/` 斜杠显式调用或 LLM 通过 function calling 自主调用）时，该 skill 应该被记录为这个 session 的"绑定 skill"；该绑定在 session 的生命周期内**不可变更**。
6. 当用户在已绑定 skill 的 session 里后续又触发了第二个、第三个不同的 skill 时，这些后续 skill 的运行过程应该允许 agent 正常执行并产出结果，但中间栏**不渲染**这些非绑定 skill 产出的 stage/step 事件。
7. 当 session 的绑定 skill 存储需要落地时，应该将其作为 session 元数据的一个显式字段（具体字段名与落地位置由 design.md 确定），不要求前端每次都从历史事件里反向扫描确定。
8. 当成果表中的新建 session 入口与并行拟制入口共存时，两者的视觉与行为应该维持现状——本 spec 不删除"方案拟制 / 并行拟制"按钮，相关交互改造见 `260424-ship-attack-parallel/`。

### 需求 6 - 不改动范围的守护

**用户故事：** 作为 v2 的评审人，我希望明确 v2 的边界，以便在实现 PR 中能区分"合理范围"与"范围蔓延"。

#### 验收标准

1. 当本次 v2 实现时，现有的"方案拟制 / 并行拟制"按钮与 `ParallelLaunchButton.tsx` / `ParallelLaunchDialog.tsx` 组件应该保持现状，不删除、不改行为、不修其在 Chromium 146.0.7680.164 snap 下的可见性 bug；这些全部归属 `260424-ship-attack-parallel/`。
2. 当本次 v2 实现时，AskUserQuestion 工具调用的渲染行为应该保持现状，不修复其"工具被调用但前端未弹出选择卡片"的 bug；该 bug 归属 `260424-ship-attack-parallel/`。
3. 当本次 v2 实现时，whatif 重跑机制（mark_deprecated / branch_tip / DEPRECATED_PREFIX 等）应该保持现状，不改动其协议与行为。
4. 当本次 v2 实现时，全屏对话视图（`FullscreenChatView`）中的对话、输入、附件逻辑应该保持现状；**仅**阶段栏的下拉行为和卡片引用按钮需要跟随需求 1、4 同步更新。
5. 当本次 v2 实现时，左栏对话窗与成果表的布局、列表交互应该保持现状；**仅**成果表条目的名字/时间展示跟随需求 3 更新，且去掉 `?skill=xxx` 的 URL 绑定（需求 5）。
6. 当本次 v2 实现时，skill 的"意图识别"依赖 LLM 自带的 function calling 能力；本 spec 不新增独立的意图识别模块、不修改 LLM prompt 里识别 skill 的相关指令。
7. 当本次 v2 实现时，历史 session 不做命名迁移；迁移脚本、数据回填等工作不属于本 spec 的交付范围。历史 session 在新 UI 下应能正常加载和展示（使用旧的 intent 文本、按新时间格式渲染）。
