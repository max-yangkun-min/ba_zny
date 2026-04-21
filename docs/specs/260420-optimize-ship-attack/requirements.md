# 需求文档

## 简介

在 `/ship-attack` 页面上新增/优化六项能力，使 skill 的"阶段→步骤"结构可被自描述、运行过程可视、产出可被用户引用并二次追问、对话窗可全屏浏览、支持以不同权重维度并行生成多方案、支持预览用户上传的附件。

本次需求以 `agent_env/skills/航母编队多轴反舰饱和打击` 为典型 skill，所有能力均以"skill 自描述驱动"为原则——SKILL.md frontmatter 有声明则显示/启用，未声明则自动隐藏，保持页面对其他 skill 的普适性。

### 范围前提（v2：主 skill 显式绑定）

**本节已按 design-v2.md 重写。核心变化：不再通过"session 下 skill 数量"推断主 skill，改为在创建 session 时显式绑定 `primary_skill_id` 并生成配置快照。**

- 当前阶段 `/ship-attack` 页面只服务于 `agent_env/skills/` 下的本地 skill
- **一个 session 可以拥有多个可用 skill，但 ship-attack 页面只消费它的主 skill**
  - `SessionInfo` 新增字段 `primary_skill_id`，在创建 session 时显式写入
  - 其他 skill（辅助、依赖、template 预加载的）作为 session 内"可调用能力"存在，不影响页面骨架
- **主 skill 配置快照**：session 创建时从 skill registry 读取配置，写入 `session_root/.blade/primary-skill.json`
  - 包含 `skill_id / title / description / stages / parallel_modes / captured_at`
  - 快照生成后**不再受 SKILL.md 后续变更影响**，保证历史会话的 UI 结构稳定
  - 重跑、重同步都不改写快照；`primary_skill_id` 创建后也不变
- **页面骨架的唯一数据源** 是快照，而非 `/api/sessions/{id}/skills` 或 `/api/skills/{id}`
  - `GET /api/sessions/{id}/skills` 的语义回归"列出 session 可用 skill"，不承担主 skill 判定
  - ship-attack 的门控规则改为：
    - `primary_skill_id` 为空 → 显示"该会话未绑定作战流程 skill"提示（引导用户从 skill 入口创建新 session）
    - `primary_skill_snapshot` 缺失 → 显示"该会话的 skill 配置未初始化完成"
    - 不再因为"session 里有多个 skill"拒绝进入
- **不兼容老 session**：v1 未设置 `primary_skill_id` 的历史 session 不自动回填；用户需从 skill 入口重新创建新 session 才能使用 ship-attack 页面

---

## 需求

### 需求 1 — 阶段 + 步骤两级进度条

**用户故事：** 作为业务用户（财务/法务/PM 等非技术人员），我想要在 ship-attack 页中清晰看到 skill 的"阶段 → 步骤"两级执行结构并实时感知进度，以便我能随时知道任务推进到哪里、哪一步完成或失败。

#### 验收标准

1. 当 SKILL.md frontmatter 中声明了 `stages` 字段时，中栏"成果详情"正上方应渲染一条"阶段+步骤"两级进度条
2. 当 SKILL.md 未声明 `stages` 时，该进度条应整体隐藏，页面回退到当前的单级步骤条样式
3. 进度条渲染的步骤数量应等于 SKILL.md 声明的**全部步骤数**（而不仅是已经运行出来的步骤）——未运行的步骤也必须可见，显示为"未开始"态
4. 阶段条的每个阶段应根据其所包含的步骤状态聚合显示：任一步骤失败则阶段为失败；任一步骤进行中则阶段为进行中；全部完成（含 skipped）则阶段为完成；否则为未开始
5. 阶段与步骤应使用不同的视觉态：完成（绿）、进行中（蓝，带转圈图标）、未开始（灰）、失败（红，带叉号）
6. 当用户点击任一阶段徽章时，应联动：左栏对话窗滚动到该阶段第一个步骤对应的消息锚点；中栏成果详情滚动到对应卡片；右栏切换显示该步骤的 detail pane
7. 当用户点击任一步骤徽章时，应联动：左栏对话窗滚动到该步骤对应的消息锚点；中栏滚动到对应卡片；右栏切换显示该步骤的 detail pane
8. 对话窗的锚定**复用现有 `useMessageStepMap()` hook**（基于工具调用结果的 `stepN_xxx` 路径和 tool_name 映射），不新增基于文本正则的定位逻辑
9. 右栏保持"当前选中 step 的 detail pane"结构；点击徽章的联动是**切换**右栏内容，不是滚动

---

### 需求 2 — 多方案并行生成按钮

**用户故事：** 作为业务用户，我想要针对同一个任务以不同权重维度（如"防御优先 / 攻击优先 / 价值优先"）一次性并行生成多个方案，以便我能横向对比不同策略倾向的结果，而不必依次手工发起。

#### 验收标准

1. 当 SKILL.md frontmatter 中声明了 `parallel_modes` 字段时，左栏"对话窗"标题文字右侧应显示"多方案并行"按钮
2. 当 SKILL.md 未声明 `parallel_modes` 时，该按钮应隐藏
3. 当用户点击该按钮时，应弹出一个配置浮层，浮层包含：
   - 维度多选列表（来自 `parallel_modes` 声明）
   - 一个"基准任务描述"文本框（用户在此填写本次任务的基准输入；浮层打开时预填当前 `ChatInput` 的草稿文本，可编辑）
4. 当用户勾选 N 个维度（N ≥ 1）并点击"启动"时，系统应**为每一个选中的维度新建一个独立 session**，共起 N 个 session；每个新 session 应**继承当前 session 的 `template_id`**（通过 `createSession(intent, template_id)` 传入），以保证相同的模板上下文
5. 每个新 session 的首条用户消息格式为：`{prompt_hint}\n\n{基准任务描述}`
6. 各 session 之间相互独立，可并行运行，成果表中同时出现 N 条新条目；用户可在成果表中切换查看每个 session 的执行进度与产出
7. SKILL.md 的 `parallel_modes` 字段结构为数组，每个元素至少包含 `id`（英文标识）、`name`（中文显示名）、`prompt_hint`（注入到首条消息的权重说明文本）

---

### 需求 3 — 对话窗全屏模式

**用户故事：** 作为业务用户，我想要把对话窗切换到全屏视图专注阅读和追问，并能随时退出回到三栏视图，以便在消息密集或深度阅读时获得更大的视野。

#### 验收标准

1. 当用户点击左栏对话窗标题栏上的"全屏"按钮时，页面应进入对话窗全屏模式
2. 全屏模式下，对话窗应独占视口，样式参考豆包全屏对话页（顶部标题区、中部消息区、底部输入区）
3. 全屏模式下应保留"阶段+步骤"进度条的缩略版本（置于顶部），使用户仍能感知任务推进位置
4. 全屏模式下点击缩略进度条的阶段 / 步骤徽章，对话窗内部应同步滚动到对应消息锚点（规则同需求 1.8）
5. 全屏视图应提供"返回"按钮，点击后退出全屏、恢复三栏视图，且对话窗滚动位置与切换前保持一致
6. 全屏模式的切换应通过 **CSS 显隐**（`display: none`）实现，而非条件渲染，以避免消息组件重挂载导致滚动位置丢失与流式状态中断
7. 全屏视图底部的输入按钮行（文件 / 文件夹 / 开启规划 / 提示文字 / 发送）应与三栏模式的 `ChatInput` **样式和行为保持一致**
8. 切换全屏时，用户**尚未发送的输入草稿、已挂未发的附件、上传队列状态**应在两个视图间共享；从三栏切到全屏（或反之）后，用户看到的是同一份草稿/附件/上传进度，不会消失或回退

---

### 需求 4 — 成果卡片引用到消息栏

**用户故事：** 作为业务用户，我想要在 skill 运行结束后把某个步骤成果卡片中"卡片头"或"关键输出"作为引用加入到输入框，以便我能针对具体成果向模型追问。

#### 验收标准

1. 当 skill 整体运行结束（即所有步骤非 `in_progress` 状态）后，中栏成果详情中每张步骤卡片应支持两处引用入口：
   - **卡片头**（卡片级引用，含该步骤的阶段总结全文）
   - **关键输出**区（仅引用关键输出文件清单）
2. 本次需求**不涉及卡片信息架构变更**，引用入口只加在当前 `StageCard` 已有的"卡片头"和"关键输出"两块上
3. 当用户点击任一"引用"按钮时，对应卡片或关键输出块应以引用 chip 的形式附加到对话窗输入框上方
4. 一个输入框可同时挂载多个引用 chip；每个 chip 可单独移除
5. 引用内容应来源于**结构化数据源**（后端已存在的 `summary.md` 文件内容 + `files` 文件清单），**不从浏览器 DOM 提取文本**
6. 用户发送消息时，引用内容应随消息一并提交给模型，引用格式需在提交内容中明确标注其来源（步骤编号 + 引用类型），便于模型识别
7. skill 仍在运行期间（存在 `in_progress` 步骤时），不显示引用按钮；避免用户引用尚未稳定的中间产出

---

### 需求 5 — 基于引用的 What-if 重跑

**用户故事：** 作为业务用户，我想要在引用某步骤的成果并追问假设性问题时（例如"如果总载弹不是 48 而是 480 会发生什么"），系统能够从被引用内容所属的那个步骤开始，沿着当前 session 把后续步骤全部重跑一遍，且重跑结果是**真正基于新假设**推演出来的而不是沿用旧结论，以便我快速获得"改一个假设、看全盘结果"的新方案。

#### 验收标准

1. 当用户在对话窗输入框中挂载了至少一个"引用 chip"并发送消息时，系统应识别每个 chip 所属的步骤编号 N
2. 若多个 chip 属于不同步骤，重跑起点取其中最小的步骤编号 `min(N)`
3. 重跑操作应在**原 session 内继续**进行，不新开 session
4. 重跑范围为：从 step `min(N)` 起，直至 skill 定义的最后一个步骤，覆盖区间内所有步骤
5. 重跑开始前，进度条中 `[min(N), 末尾]` 区间内的步骤状态应由"完成"重置为"未开始"，相应的成果详情卡片应进入"重跑中"视觉态
6. 重跑过程中，用户在对话窗输入框中挂载的 chip 内容 + 问题文本应注入给模型，作为重跑时的新约束条件
7. 重跑时模型可见的上下文应包含 step `1..(min(N)-1)` 区间的完整历史消息和产物目录，保证重跑基于前置步骤的真实数据延续
8. 为避免 LLM 沿用旧结论，重跑启动时系统应对 step `[min(N), 末尾]` 的历史消息和产物做"逻辑作废"处理：
   - **历史消息侧**：前端基于现有 `useMessageStepMap()` 能推出 step N..END 区间的消息 `entry_ids`；whatif 发送时随 payload 一并提交给后端（字段名 `deprecate_entry_ids`）；后端 `HistoryStore` 按这份 id 列表打 `deprecated_by_rerun` 标记（不物理删除）；`ContextBuilder` 拼 LLM 上下文时，给这些消息文本前缀 `[已作废 · whatif 重跑]`
   - **产物目录侧**：将 `session_workspace/step{N}_xxx/` 目录改名为 `session_workspace/step{N}_xxx.deprecated_{timestamp}/`，让后续 step 的 agent 读到的不是旧数据
9. "逻辑作废"处理完成后，系统在拼 prompt 时在新用户消息前加一段明确提示："**以下消息和 step 产物标记为 deprecated_by_rerun，请基于最新用户假设从 step{min(N)} 开始完整重新推演，不要复用旧结论。**"
10. 作废的产物文件仍保留在磁盘上（目录改名为 `.deprecated_{timestamp}`），**本期 UI 不提供直接查看旧方案的入口**；此能力留到后续版本（若用户需要可通过文件系统或后续版本的"历史版本"视图访问）

---

### 需求 6 — 用户上传文件预览

**用户故事：** 作为业务用户，我想要点击对话窗中我曾上传过的附件，就能直接查看其内容，以便我能核对我发给模型的素材是否正确。

#### 验收标准

1. 当用户在对话窗输入框上传文件并发送后，对话窗中对应消息上显示的附件条目应可点击
2. 本需求的改造落点是 `web/packages/core/src/components/chat/` 下的共享组件 `MessageFileAttachmentList` 和 `TextAttachmentPills`，**不在 ship-attack 目录下新造附件渲染层**；改造受益于所有复用这些组件的页面（Home、Chat、Ship-attack 等）
3. **除了附件 pill，`UserMessageBubble` 里当前直接渲染成 `<img>` 的用户上传图片也应可点击预览**（改造点在 `UserMessageBubble.tsx:74` 附近的 `<img>` 块）
4. 预览分派按**文件名扩展名**进行（当前消息 schema 不含 mime_type，按扩展名是现实可行方案）：
   - 静态图片：`.png / .jpg / .jpeg / .bmp / .svg / .heic / .avif`
   - **动图**（浏览器 `<img>` 原生播放）：`.gif / .webp / .apng`
   - 上述两类均走 **ImageLightbox**（复用项目中现有的 ImageLightbox，从 `ship-attack/right/` 移到共享位置）；lightbox 渲染用 `<img>` 即可，浏览器会自动播放动图
   - 文本型：`.md / .json / .txt / .yaml / .yml` — 走 `FilePreviewDialog` 的文本渲染分支
   - 其他类型：走 `FilePreviewDialog` 默认分支（下载或 iframe）
5. 本需求仅覆盖**用户上传**的文件；skill 运行产出的"关键输出"文件已在现有 UI 中可查看，不在本需求范围内

---

## SKILL.md Frontmatter 结构约定（跨需求共享）

为支持需求 1 与需求 2，SKILL.md frontmatter 中新增两个可选字段：

```yaml
---
name: 航母编队多轴反舰饱和打击
description: ...

stages:
  - id: planning
    name: 前置规划
    steps:
      - { n: 1, label: 态势分析 }
      - { n: 2, label: 威胁识别 }
      - { n: 3, label: 航渡部署 }
      - { n: 4, label: 兵力部署 }
  - id: execution
    name: 打击执行
    steps:
      - { n: 5, label: 武器配置 }
      - { n: 6, label: 立体打击 }
      - { n: 7, label: 航线规划 }
      - { n: 8, label: 齐射方案 }
  - id: review
    name: 复盘汇总
    steps:
      - { n: 9, label: 综合态势 }

parallel_modes:
  - id: defense
    name: 防御优先
    prompt_hint: 以降低己方损失为首要目标，适度放弃攻击强度换取生存能力。
  - id: attack
    name: 攻击优先
    prompt_hint: 以最大化毁伤敌方为首要目标，可承担较高己方损耗。
  - id: value
    name: 价值优先
    prompt_hint: 以成本/效能比最优为首要目标，综合权衡攻防与资源消耗。
---
```

- `stages[].steps[]` 每个元素声明一个步骤：
  - `n`（必填）：步骤编号，与 `scripts/step{N}_xxx.py` 文件名中的 N 对应
  - `label`（必填）：步骤显示名。**该字段是"未运行步骤"在 UI 上显示标题的唯一来源**。已运行的步骤优先显示 task goal 或输出目录名，未运行的步骤显示 `label`
- 整份 `stages[]` 展开后的 `steps[].n` 列表作为 **canonical step manifest** 的唯一来源
- `parallel_modes[].prompt_hint` 在启动并行 session 时作为首条用户消息的附加说明注入
- 两个字段均为可选，未声明时对应 UI 自动隐藏，保持对其他 skill 的普适性

### v2 读取时机

- **读取时机**：session 创建时一次性从 skill registry 读取 frontmatter，写入 `session_root/.blade/primary-skill.json`
- **运行态读取**：ship-attack 页面 / StageStepBar / ParallelLaunchButton 等**不再**实时读 `/api/skills/{id}`，统一从 snapshot 读取
- **变更隔离**：SKILL.md 后续修改（例如增加步骤、改文案）对已有 session 不生效；新 session 才会用新 frontmatter 生成快照
