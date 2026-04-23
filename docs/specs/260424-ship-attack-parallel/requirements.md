# 需求文档

## 简介

本 spec 承接 `260424-ship-attack-v2/`（ship-attack v2 的基础改造），专门处理"并行拟制"交互模型的重构。v2 主线 spec 在范围收敛时把"并行"相关内容整体拆到本 spec，独立推进。

v2 主线已保持"方案拟制 / 并行拟制"按钮不动。本 spec 的目标是把"并行"从"显式独立按钮"下沉为"AskUserQuestion 分支点的自然派生"：

- skill 作者在 AskUserQuestion 的问题数据里显式标注 `parallel: true`；
- 用户在 `parallel: true` 的问题上多选即触发 fork，原 session 跑第一个选项、其余选项各自派生新子 session；
- 作为并行 UI 的前置依赖，修复"AskUserQuestion 工具被调用但前端未弹出选择卡片"的渲染 bug；
- parallel 生效后，删除现有"方案拟制 / 并行拟制"独立按钮、`ParallelLaunchButton.tsx` 与 `ParallelLaunchDialog.tsx`；
- session 命名改为能反映"绑定 skill + 依次累积的并行选项链"的结构化名字，并把"绑定 skill 从父 session 继承 / 从触发 parallel 的 skill 重绑"这些规则钉死。

本 spec **依赖**：`260424-ship-attack-v2/` 定义的"session 绑定 skill"字段与"中间栏运行态渲染"能力（绑定 skill 决定中间栏按哪个 skill 渲染 stage/step）。实现顺序：v2 主线先行或同步，本 spec 在其交付后/同期落地。

本 spec **不处理**的内容：v2 主线已覆盖的内容（阶段栏下拉、中间栏动态化、入口形态解绑、基础命名、卡片引用细化）、whatif 重跑、全屏视图细节、历史 session 命名迁移。

## 需求

### 需求 1 - AskUserQuestion 选择卡片渲染 bug 前置修复

**用户故事：** 作为用户，我希望 agent 调用 AskUserQuestion 工具时能看到带选项的选择卡片并回答它；作为 parallel 交互的设计前提，该卡片必须能正常渲染，否则后续 `parallel: true` 多选触发 fork 的入口根本不存在。

#### 现场描述

session `0423-0333-0xrc` 中存在该 bug：agent 调用了 AskUserQuestion 工具（对话窗显示"向用户提问 x1"），但前端渲染为普通的"已执行工具调用"折叠条，没有展开为带可点击选项的选择卡片（`AskUserQuestionBlock`）。用户因此无法看到/回答问题。定位有两个方向：

- 后端：事件结构、tool 结果 payload 不符合前端 `parseAskUserQuestion()` 的解析预期。
- 前端：`parseAskUserQuestion()` 的匹配条件太严或分支缺失。

具体哪边修以 design.md 定位后决定。

#### 验收标准

1. 当 agent 成功调用 AskUserQuestion 工具、产出结构化问题与选项数据时，前端对话窗应该渲染为带可点击选项的选择卡片（`AskUserQuestionBlock`），而不是折叠为普通工具调用条。
2. 当修复定位到后端时，应该调整后端结构让其符合前端现有 `parseAskUserQuestion()` 约定；当定位到前端时，应该调整前端解析逻辑。选择哪一端修以不引入破坏性兼容为准。
3. 当该 bug 修复完成后，历史 session（包含 `0423-0333-0xrc` 在内的已存在 session）重新加载时，AskUserQuestion 卡片应该也能正确渲染出来，遵循项目 CLAUDE.md 中"流式/历史一致性"约定。
4. 当 bug 修复完成后，前端 AskUserQuestion 卡片的现有交互（单选/多选、自定义输入、确认/确认中按钮状态、已回答回显）应该全部保持不变，不因修复引入回归。

### 需求 2 - AskUserQuestion 的 `parallel: true` 字段与多选触发 fork

**用户故事：** 作为 skill 作者，我希望在 AskUserQuestion 的问题数据里显式标注某个问题是"并行分支点"；当用户多选该问题的选项时，系统自动把"当前 session 跑首个选项、其他选项各自派生新 session"的并行过程跑起来——我不需要在 skill 里手写并行逻辑，也不需要在前端引导用户走独立入口。

#### 验收标准

1. 当 skill 作者在某个 AskUserQuestion 问题的数据中设置 `parallel: true` 时，该问题在前端卡片上应该**显式提示**用户"选择多个选项将并行探索"（文案具体以设计为准，但语义必须清楚）。
2. 当 AskUserQuestion 问题未标注 `parallel: true`（或字段缺省）时，该问题即使是多选题也应该表现为普通多选，用户多选**不**触发任何 fork 行为、**不**改 session 名。
3. 当用户在标注 `parallel: true` 的问题上只选择一个选项并确认时，当前 session 应该正常继续，不创建新 session。
4. 当用户在标注 `parallel: true` 的问题上选择 N 个选项（N ≥ 2）并确认时，系统应该按**问题原始选项列表的顺序**把用户已选中的选项筛出（而不是按用户的点击顺序、也不是按提交 payload 顺序），得到有序列表 `[S_1, S_2, ..., S_N]`。
   - 当前 session 使用 `S_1` 作为本次 AskUserQuestion 的回答继续执行
   - 为 `S_2, ..., S_N` 中的每一个选项额外创建一个新子 session，各子 session 使用对应的 `S_i` 作为该 AskUserQuestion 的回答继续执行
5. 当并行触发创建子 session 时，每个子 session 应该通过**硬拷贝**的方式复制当前 session 在分叉点**之前**的全部对话历史——子 session 的 history 文件内容为父文件的实际字节级拷贝，父 session 后续更改（whatif、命名修改、补充发言）不会反向影响已 fork 出的子 session。
6. 当并行创建的多个 session 在分叉后继续对话时，各 session 的后续对话、事件、引用状态应该完全独立，互不影响。
7. 当子 session 创建完成后，其 agent loop 应该采取**懒启动**策略：仅当用户在前端显式切换到某个子 session 时，该子 session 才开始执行 agent loop；未被选中的子 session 停留在"已派生、待启动"的状态。
8. 当一个 `parallel: true` 问题附带的可选项总数超过 4 个时，前端不强制限制用户选择上限；实际限制由 skill 作者在选项数量上自行控制（通常不超过 4 个）。
9. 当 AskUserQuestion 的其他现有交互（自定义输入、确认/确认中按钮状态、已回答回显）需要保留时，这些行为不应因本需求被改变。

### 需求 3 - parallel fork 的子 session 绑定 skill 规则

**用户故事：** 作为同时在多个并行 session 里工作的用户，我希望每个子 session 的中间栏都能稳定渲染出它该跑的 skill 的 stage/step，而不是错误地继承父 session 的绑定 skill 导致中间栏错位。

#### 验收标准

1. 当 parallel fork 创建子 session 时，子 session 的**绑定 skill** 应该设置为"发出本次 `parallel: true` 问题的 skill"（即调用该 AskUserQuestion 工具的 skill），与父 session 的绑定 skill 无关。
2. 当触发分叉的 skill 恰好就是父 session 的绑定 skill 时，父子两者的绑定 skill 相同；当父 session 在执行过程中调用了第二个 skill、该第二个 skill 发出了 parallel 问题时，子 session 的绑定 skill = 第二个 skill，而非父 session 的绑定 skill。
3. 当子 session 的绑定 skill 按第 1 条确定后，**不**经过"首次触发的 skill 即绑定"这一规则重新判定（见 `260424-ship-attack-v2/` 需求 5.5）——因为子 session 硬拷贝了父 session 分叉点之前的历史，若套用"首次触发"规则会错误地继承父 session 的绑定 skill。
4. 当 AskUserQuestion 的 `parallel: true` 出现在非绑定 skill 的问题上（即父 session 中途调用的第二个 skill 发出的问题）时，fork 行为**仍然生效**（parallel 是 AskUserQuestion 的通用能力，不绑 skill）；fork 出的子 session 按第 1 条将绑定 skill 设置为该非绑定 skill，从而在子 session 中，该 skill 的 stage/step 事件被正常渲染。
5. 当子 session 的绑定 skill 存储落地时，应该沿用 `260424-ship-attack-v2/` 需求 5.7 定义的同一元数据字段；不为 fork 场景新增独立字段。

### 需求 4 - Session 命名链

**用户故事：** 作为同时跑多条方案的用户，我希望 session 名字能够继承父会话的语境并在每个 `parallel: true` 分支点追加被采纳的选项，以便在成果表里一眼辨别每条 session 从哪条分支链走来、落在了哪个选项上。

#### 统一规则

session 名字由"基础名"和一个或多个"分支选项文本段"用 ` · ` 拼接而成。基础名来自 session 创建时的初始 skill 名（v2 主线需求 3.1 已定义）；每次遇到 `parallel: true` 分支点并产生"该 session 的采纳选项"时，就向名字末尾追加一段 ` · {选项 label}`。非 parallel 的 AskUserQuestion 不影响命名。

#### 验收标准

1. 当一个用户手动新建 session、其绑定 skill 尚未经过任何 `parallel: true` 分支点时，session 名字应该只显示绑定 skill 的名字（与 v2 主线需求 3.1 一致，例如 `abc`）。
2. 当一个 session 经过一个 `parallel: true` 分支点、并从该问题中产生了一个"本 session 的采纳选项"（单选一项 → 该项；并行多选 → 根据需求 2.4，父 session 采纳 `S_1`、各子 session 分别采纳 `S_2, ..., S_N`）时，该 session 的名字应该在其当前名字基础上追加 ` · {选项 label}`（例如 `abc · amy`）。
3. 当一个 session 后续再经过第二个、第三个 `parallel: true` 分支点时，每次都应该继续以"当前名字 + ` · {本次采纳选项 label}`"的方式追加（例如父 `abc · amy` 再经历 apple/banana/chocolate 的 parallel 问题、选了 banana 和 chocolate，父变为 `abc · amy · banana`，新子 session 为 `abc · amy · chocolate`）。
4. 当 session 在执行过程中遇到**非** `parallel: true` 的 AskUserQuestion（无论单选、多选、自定义输入）时，session 名字**不应**发生任何变化。
5. 当 parallel fork 创建子 session 时，子 session 的**基础名字**应该直接继承"父 session 在分叉点这一刻的名字"（即包含父截至分叉点为止已累积的所有分支段），然后按第 2 条在此基础上追加子 session 自己被分到的选项 label。父 session 同样在自己的当前名字后追加自己采纳的选项 label，两者互不重复。
6. 当 session 在执行过程中调用了**非绑定 skill** 且该非绑定 skill 触发了 `parallel: true` 分支点时：
   - 父 session 自身的名字**不**追加该分支的选项 label（因为父 session 的中间栏本来就不渲染非绑定 skill 的 stage/step，命名链也同步忽略）。
   - fork 出的子 session 绑定 skill = 该非绑定 skill（需求 3.4），但子 session 的**基础名字**仍然继承"父 session 在分叉点这一刻的名字"（第 5 条），再追加子 session 的采纳选项 label；子 session 名字前缀因此反映的是父的语境，而非子自身绑定 skill 的名字。
7. 当命名规则依赖的分支选项文本来自 AskUserQuestion 的选项时，追加内容应该使用用户看到的选项显示文本（label），而不是内部 id。
8. 当命名链更新落地时，应该**持久化到 session 元数据（SessionIndex.intent 或等价字段）**，由后端在每次 parallel 采纳时一次性计算并写入；前端不每次从历史事件扫描重算。

### 需求 5 - 删除现有独立并行拟制入口

**用户故事：** 作为产品经理，我希望 parallel 能力上线后，ship-attack 只保留一个明确的"新建 session"入口，并行通过 AskUserQuestion 自然触发，不再存在两个相互割裂的并行入口。

#### 验收标准

1. 当本 spec 实现完成时，成果表标题右侧应该只显示一个"新建 session"按钮，不应该再存在"方案拟制"或"并行拟制"按钮。
2. 当代码库中存在 `ParallelLaunchButton.tsx`、`ParallelLaunchDialog.tsx` 及其相关引用时，这些文件与引用应该被彻底删除（不保留任何冗余代码或导入）。
3. 当用户点击"新建 session"按钮时，应该直接进入 v2 主线需求 5.4 定义的流程（重置三栏为空骨架 + 空对话窗），不再弹任何 skill 选择 dialog、也不再要求用户选择单跑/并行。
4. 当"新建 session"按钮在项目支持的 Chromium 系浏览器中渲染时，按钮应该正常可见（不被折叠、不被裁剪、宽高与背景色文字色都能正常显示）。已知复现用例为 Chromium 146.0.7680.164 snap，该具体版本作为回归测试用例保留在 design.md / 测试说明中。
5. 当原有"并行拟制"按钮对应的维度/基准任务配置流程被替代时，其能力应该完全由 `parallel: true` + AskUserQuestion 覆盖；若有无法覆盖的少数场景（例如现有某个 skill 依赖独立并行按钮的前置配置），应在 design.md 中明确列出并给出迁移方案。

### 需求 6 - 不改动范围的守护

**用户故事：** 作为 parallel 专题的评审人，我希望明确本 spec 的边界，以便在实现 PR 中能区分"合理范围"与"范围蔓延"。

#### 验收标准

1. 当本 spec 实现时，v2 主线（`260424-ship-attack-v2/`）已落地的阶段栏下拉、中间栏运行态渲染、入口形态解绑、卡片引用细化、session 绑定 skill 等能力应该保持现状，不改动其协议与行为，仅新增对 `parallel: true` 的支持与 fork 子 session 的元数据写入。
2. 当本 spec 实现时，whatif 重跑机制（mark_deprecated / branch_tip / DEPRECATED_PREFIX 等）应该保持现状，不改动其协议与行为。
3. 当本 spec 实现时，历史 session（含 `0423-0333-0xrc` 等）的命名不做迁移；但该 session 在需求 1 修复后应能正常渲染出 AskUserQuestion 卡片。
4. 当本 spec 实现时，skill 的"意图识别"依赖 LLM 自带的 function calling 能力；本 spec 不新增独立的意图识别模块、不修改 LLM prompt 里识别 skill 的相关指令。
