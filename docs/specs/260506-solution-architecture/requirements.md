# 需求文档

> 本文中“AGENTS.md.j2 进入 system prompt”的部分已被 [Prompt / Context Assembly](../260817-prompt-context-assembly/) 取代；当前渲染正文进入 `agent-instructions` User Context。Solution 架构的其余历史决策保留不变。

## 简介

引入"解决方案（Solution）"作为 Blade Agent 的顶层使用单元。一个 Solution 把"自定义系统提示词 + 初始化脚本 + 内置技能 + 前端布局"打成一个独立的"App"包。`ModeSpec`（planning / executing）保留并继续作为 core 内置概念。

**采用并存策略（方案 B）：**
- 现有 `SessionTemplate` **不删除、不新增内容**，作为废弃（deprecated）机制保留
- 新增 `Solution` 作为另一种顶层抽象，与 `SessionTemplate` 在系统中并存一段时间
- 一个 session 绑定 `solution_id` **或** `template_id`（互斥）
- 这条约束需要写入项目根 `CLAUDE.md` 与 `AGENTS.md`：禁止再向 `SessionTemplate` 体系新增内容

**首期范围（本 PR）：**
- 完成 Solution 概念建模、目录结构、`solution.yaml` manifest、Jinja2 系统提示词渲染
- DB 仅 `ALTER TABLE sessions ADD COLUMN solution_id TEXT`，不回填、不双写
- 完整迁移到 Solution 形态的内置项：`default`（默认入口，无需手动选择即直达）、`skill_editor`
- `vibe_coding`、`ship_attack` 维持现状，继续以 `SessionTemplate` 存在
- 前端引入 `layout_type` 概念与 `/sol/<id>/sess/<id>` 路由；首期实现 `skill-editor` 与 `default` 两个 layout
- Launcher 同时展示 Solution 卡片与现有 SessionTemplate 卡片

**非目标（本 PR 不做）：**
- Solution Registry 远程下载、签名、版本管理、`.blade_sol.zip` 打包
- vibe-coding-editor / ship-attack 的 Solution 化迁移
- `SessionTemplate` 删除与数据库 `template_id` 列的清理
- `BLADE_SOLUTION_PATHS` 等外部源目录注入（Solution 全部内置在 blade-agent 仓库）
- Skill `scope` 字段、私有命名空间、ID 冲突校验等隔离机制（参见决策 D-07）
- `allow_skill_search` 字段、Solution 整目录镜像快照（参见 D-09 / D-13）

## 关键决策

> 编号化的关键决策，便于在 design.md / tasks.md / Codex 审查中引用。

- **D-01 并存而非替换**：`Solution` 与 `SessionTemplate` 在代码层面并存。`SessionTemplate` 标记为 deprecated；SKILL_EDITOR 在本期被 Solution 实现替代后从 `SessionTemplate` 注册表中移除；DEFAULT 继续作为普通 chat 的兼容模板概念，不注册为 Solution；VIBE_CODING、SHIP_ATTACK 保留。禁止再向 `SessionTemplate` 注册表新增条目。
- **D-02 不可切换**：session 与 `solution_id`（或 `template_id`）一对一绑定，两者互斥；session 创建后不可修改。无 `solution_id` 也无 `template_id` 的 session 表示普通默认 chat。
- **D-03 默认入口**：默认入口承担"原裸会话默认体验"，不绑定 Solution，以保留 SearchSkills、auto-search、全局 skill 快照同步和 resync 能力。用户不指定 Solution 时，后端创建普通 chat。
- **D-04 Jinja2 系统提示词**：`AGENTS.md.j2` 是可选文件；存在时在 Solution 注册时**编译一次**，运行期每次构建 LLM 上下文用当前变量 `render()`（缓存编译产物，不缓存渲染结果，因为 mode/current_date/session/user 等变量会变）；不存在时按空模板处理。失败直接报错并暴露到前端，无静默回退。仅 Solution 路径走 Jinja2；SessionTemplate 路径继续用现有字符串拼接。`{% include %}` 通过空 `BaseLoader` 实现禁用。
- **D-05 注入变量集合**：`workspace_dir / current_date / user.* / session.id / solution.* / mode.*` 六类，**不注入可见 skill 列表**。
- **D-06 init/run.sh 同步执行**：`session.create` 成功且 workspace 建好后同步执行；失败或超时则会话创建失败；**默认超时 120 秒**（避免卡死创建 API），不限网；通过 `WORKSPACE_DIR` 与 `SOLUTION_DIR` 两个环境变量与外界交互。
- **D-07 不引入 skill scope 隔离**：因 Solution 全部内置在 blade-agent 仓库 + 启动时把可见 skill 快照到 session 的 skill 目录，"隔离"主要由会话 skill 快照与 manifest 控制达成。**不为 SkillRegistry 引入 `scope` 字段、不引入 `solution:<id>/<skill_id>` 命名空间。** 私有 skill 与 imported_skills 在拷入同一 session skill 目录时仍要做路径冲突校验，避免覆盖（见需求 1.6）。
- **D-08 Skill 注入机制**：Solution 启动时，引擎把"Solution 私有 skill（其 `skills/` 子目录）+ `imported_skills` 列出的全局 skill"复制到该 session 的 skill 快照目录（即现有 `skill_root` 机制），二者使用相同的 `<skill_id>/` 平铺结构；运行期 LLM 通过 AGENTS prompt 与 SkillToolProvider 触达这些 skill。SessionTemplate 路径与现有逻辑一致。
- **D-08a v3 角色技能引用**：`docs/specs/260526-solution-role-manifest-v3/` 已将新结构升级为 Solution 级 `skills/` + BizRole `local_skills` 引用；v3 不再支持把 skill 放在 `roles/<role_id>/skills/`。
- **D-09 Skill 工具可配置**：Solution 路径默认向 Agent 暴露 Skill 工具链；manifest 可通过 `skill_tools_enabled: false` 禁用 `SearchSkills`、`GetSkillContent`、`LoadSkillTools`、`RunSkillTool` 以及已加载的 `skill_dynamic:*` 工具。SessionTemplate 路径行为不变。
- **D-10 数据库简化迁移**：仅 `ALTER TABLE sessions ADD COLUMN solution_id TEXT`，**不回填、不双写**。读取时按 `solution_id != null` 且不是 `default` 走 Solution 路径；`solution_id=default`、`template_id=default`、两者均空都视为普通默认 chat；`template_id=skill_editor` 通过 LegacyResolver 映射到 `skill_editor` Solution；其余非空 `template_id` 走 SessionTemplate 路径；两者同时非空视为数据损坏并报错。
- **D-11 内置 Solution 注册**：`skill_editor` 完整迁移到 Solution 形态（必含 `solution.yaml`，可选 `AGENTS.md.j2`），并从 `SessionTemplate` 注册表中移除同名条目；不注册 `default` Solution；`vibe_coding`、`ship_attack` 留在 `SessionTemplate` 不动。Solution 内置目录定为 `host/src/blade_agent/host/solutions/builtin/<id>/`（具体路径在 design.md 中确认）。
- **D-12 primary skill 仅 legacy 路径使用**：`.blade/primary-skill.json` 与 `primary_skill_id` 字段保留行为不变，**但仅在 SessionTemplate 路径（特别是 `ship_attack`）下生效**。`POST /api/sessions` 在收到 `solution_id` 同时收到 `primary_skill_id` 时应当返回 4xx，避免语义污染。
- **D-13 不做完整目录快照**：本期内置 Solution 跟随 blade-agent 版本走，**不需要把 Solution 整个目录镜像到 `.blade/solution/`**。session 仅持久化 `solution_id`，运行期通过 SolutionRegistry 直接读源目录（`host/.../solutions/builtin/<id>/`）。`init/run.sh` 的 `SOLUTION_DIR` 直接指向源目录。未来引入外部 Solution 包时再补完整快照。
- **D-14 前端入口**：首页改为 Launcher，同时展示 Solution 卡片与现有 SessionTemplate 卡片；选中 Solution 后跳到 `/sol/<solution_id>/sess/<session_id>`；选中 SessionTemplate 跳现有 `/chat/<session_id>` 路由（行为不变）。
- **D-15 不提供切换**：UI 上不出现"切换到其他 Solution / Template"操作；换顶层包 = 回到 Launcher 新建 session。
- **D-16 layout_type 枚举**：首期实现 `skill-editor` 与 `default` 两个值；manifest 是内置的，未知 `layout_type` 本质是开发错误，前端应当 fallback 到 `default` 布局并在错误监控中显眼上报（不只是 console warn）。
- **D-17 文档约束**：在项目根 `CLAUDE.md` 与 `AGENTS.md` 中明确写入"`SessionTemplate` 已废弃，禁止新增条目；新顶层包必须以 Solution 形态实现。"

## 需求

### 需求 1 - Solution 包结构与 manifest

**用户故事：** 作为开发者，我想把"系统提示词 + 初始化脚本 + 私有技能 + 前端布局选择"打包成一个目录，以便像写 skill 一样写一个 Solution。

**约定的目录结构：**

```
my-solution/
├── solution.yaml         # 唯一 manifest（必需）
├── AGENTS.md.j2          # 可选；Jinja2 模板，渲染后作为 AGENTS prompt
├── init/
│   └── run.sh            # 可选；新会话创建时同步执行一次
└── skills/               # 可选；私有 skills；<skill_id>/ 平铺
    └── <skill_id>/
        └── SKILL.md
```

**约定的 `solution.yaml` 字段：**

```yaml
id: skill-editor                     # 必需，唯一标识
name: Skill Editor                   # 必需，Launcher 卡片标题
version: 0.1.0                       # 必需
description: 编辑与发布 skill        # 可选，Launcher 卡片说明
layout_type: skill-editor            # 必需，枚举：skill-editor / default
initial_mode: executing              # 可选，内置 ModeSpec id：planning / executing
initial_message: 欢迎使用…           # 可选
skill_tools_enabled: true            # 可选，默认 true；设为 false 可禁用 Skill 工具链
imported_skills:                        # 可选；除私有 skills/ 外额外引入的全局 skill ID 白名单
  - blade/git-helper
```

#### 验收标准

1. 当 Solution 目录包含 `solution.yaml` 时，系统应该能正常加载该 Solution；如果存在 `AGENTS.md.j2`，系统应该将其作为可渲染提示词模板加载。
2. 如果 Solution 目录缺少 `solution.yaml`，那么系统应该在加载阶段抛出明确错误（包含目录路径与缺失文件名）；如果缺少 `AGENTS.md.j2`，系统应该按空提示词处理。
3. 当 `solution.yaml` 包含必需字段 `id / name / version / layout_type` 时，系统应当作为合法 Solution 注册；缺任一必填字段加载失败。
4. 当 `solution.yaml` 中尝试以字符串内联 AGENTS prompt 时，系统应当报错——提示词必须走 `AGENTS.md.j2` 文件。
5. 当 `solution.yaml` 中 `imported_skills` 列出的全局 skill ID 不存在时，系统应当在加载阶段报错。
6. 当 Solution 的 `skills/` 子目录中某个 `<skill_id>` 与 `imported_skills` 中某个 `<org>/<skill_id>` 在最终复制到 session skill 快照目录时会产生路径冲突，系统应当在加载阶段报错。
7. 当 `solution.yaml` 未声明 `skill_tools_enabled` 时，系统应该默认暴露 Skill 工具链；当声明为 `false` 时，系统应该禁用 Skill 工具链。
8. _关联决策：D-04, D-05, D-08, D-09_

### 需求 2 - 系统提示词 Jinja2 渲染

**用户故事：** 作为 Solution 开发者，我想用 Jinja2 模板编写系统提示词，并基于 mode.id 做条件分支，以便 planning / executing 模式表现不同。

#### 验收标准

1. 当 LLM 上下文构建时，如果该 session 绑定 Solution 存在 `AGENTS.md.j2`，系统应当渲染它，并将渲染结果作为 system message 的一部分注入；如果不存在，则不额外注入 Solution 提示词。
2. 当渲染上下文构建时，模板应当可以访问以下变量：`workspace_dir / current_date / user.email / user.name / session.id / solution.id / solution.name / solution.version / mode.id / mode.name`。
3. 当 Jinja2 渲染抛出异常时，系统应当将错误信息（含模板路径、行号）暴露到前端事件流并中断本次 LLM 调用。
4. 当 session 走 SessionTemplate 路径时，系统应当沿用现有 PromptBuilder 的字符串拼接逻辑，不走 Jinja2 渲染。
5. 当 `AGENTS.md.j2` 中使用 `{% include %}` 时，系统应当报错（首期不支持子模板）。
6. _关联决策：D-04, D-05_

### 需求 3 - init/run.sh 初始化机制

**用户故事：** 作为 Solution 开发者，我想在 session 创建时执行一段初始化脚本，把模板文件复制到 workspace 或调用任意命令，以便准备工作环境。

#### 验收标准

1. 当 Solution 路径下 session.create 成功并完成 workspace 与 skill 快照创建后，系统应当同步执行 Solution 的 `init/run.sh`（若存在）。
2. 当 `init/run.sh` 执行时，环境变量应包含 `WORKSPACE_DIR`（绝对路径，指向 workspace 根）与 `SOLUTION_DIR`（绝对路径，指向 Solution 内置源目录，即 `host/.../solutions/builtin/<id>/`；本期不做镜像快照，详见 D-13）。
3. 当 `init/run.sh` 退出码非零时，session 创建应当失败，错误信息（含 stdout/stderr 摘要）通过 API 返回给前端。
4. 当 Solution 目录中不存在 `init/run.sh` 时，系统应当跳过执行步骤，会话创建继续。
5. 当 `init/run.sh` 执行时，cwd 应当等于 `WORKSPACE_DIR`，执行器复用现有 `LocalExecutionRuntime.command_runner`。
6. _关联决策：D-06, D-13_

### 需求 4 - Skill 装配（无 scope 隔离）

**用户故事：** 作为产品经理，我希望某个 Solution 启动后，LLM 只能看到该 Solution 显式声明的 skill，不会被无关 skill 干扰；但实现上要尽量复用现有 skill snapshot 机制，不引入新的命名空间维度。

#### 验收标准

1. 当 Solution 路径下 session 创建时，引擎应当把 Solution 的 `skills/<skill_id>/` 与 `imported_skills` 列出的全局 skill 一并复制到该 session 的 skill 快照目录，复制后的目录结构与现有 skill 快照机制一致。
2. 当 Solution 路径下运行时，系统应当不向 Agent 暴露 skill 搜索工具。
3. 当 SessionTemplate 路径或 vibe_coding / ship_attack session 运行时，skill 装配与可见性应当沿用现有逻辑，不被本期改动影响。
4. 系统应当不向 SkillRegistry 引入 `scope` 字段或 `solution:<id>/<skill_id>` 命名空间。
5. _关联决策：D-07, D-08, D-09_

### 需求 5 - Session 与 Solution 一对一绑定

**用户故事：** 作为系统维护者，我希望 session 创建后绑定的 Solution 不可改变，避免运行期切换带来的可见 skill / 提示词不一致。

#### 验收标准

1. 当客户端调用 `POST /api/sessions` 并传入 `solution_id` 时，系统应当将该 ID 持久化到 `sessions` 表的 `solution_id` 列。
2. 当客户端同时传入 `solution_id` 与 `template_id` 时，系统应当返回 4xx 错误（互斥约束）。
3. 当客户端不传 `solution_id` 也不传 `template_id` 时，后端应当创建普通默认 chat，并保持 `solution_id` 与 `template_id` 为空。
4. 如果客户端传入未注册的 `solution_id`，系统应当返回 4xx 错误并不创建 session。
5. 系统应当不提供任何 API 用于修改已有 session 的 `solution_id` 或 `template_id`。
6. 当 session 被恢复（resume）时，系统应当根据持久化的 `solution_id` / `template_id` 走对应路径重建 skill 装配与 AGENTS prompt。
7. _关联决策：D-02, D-03, D-15_

### 需求 6 - 数据库迁移（最小侵入）

**用户故事：** 作为线上维护者，我希望迁移过程零数据丢失，新代码上线后已有 `template_id` session 仍可正常打开。

#### 验收标准

1. 当迁移脚本执行时，系统应当对 `sessions` 表执行 `ALTER TABLE ADD COLUMN solution_id TEXT`。
2. 系统应当不对 `template_id` 做任何回填或重命名操作。
3. 当 `SessionIndex` 读取一行 session 时，应当根据 `solution_id` / `template_id` 哪个非空决定走 Solution 路径还是 SessionTemplate 路径；`solution_id=default`、`template_id=default`、两者均空都视为普通默认 chat；两者同时非空视为数据损坏并报错。
4. 事件流 payload 在新走 Solution 路径时使用 `solution_id` 字段；在走 SessionTemplate 路径时继续使用 `template_id`。
5. _关联决策：D-10_

### 需求 7 - 历史 session 兼容

**用户故事：** 作为现有用户，我希望升级后已有的所有 SessionTemplate 会话仍可正常打开。

#### 验收标准

1. 当系统启动时，应当注册内置 Solution `skill_editor`，不注册 `default` Solution，并从 `SessionTemplate` 注册表中移除 `skill_editor` 同名条目，保留 `vibe_coding` / `ship_attack`。
2. 当数据库已有 `template_id=ship_attack` 或 `template_id=vibe_coding` 的 session 在升级后被打开时，系统应当沿用现有 `SessionTemplate` 路径，行为完全不变。
3. 当数据库已有 `template_id=default` 的 session 在升级后被打开时，系统应当兼容为普通默认 chat；当数据库已有 `template_id=skill_editor` 的 session 被打开时，系统应当通过显式的 **legacy resolver**（白名单映射表 `{"skill_editor": "skill_editor"}`）转换为 `skill_editor` Solution 并按 Solution 路径加载。
4. 当 legacy resolver 未命中（如未来出现陌生的 template_id）时，系统应当回退到普通默认 chat，并在日志中记录 warning。
4. _关联决策：D-01, D-11_

### 需求 8 - 前端 Launcher 与路由

**用户故事：** 作为终端用户，我想在首页同时看到所有 Solution 卡片与 SessionTemplate 卡片，每张卡片代表一个独立"App"。

#### 验收标准

1. 当用户访问首页时，系统应当展示所有已注册 Solution 的卡片列表与所有已注册 SessionTemplate 的卡片列表，分组展示（Solution 在前，SessionTemplate 在后并标注"经典"或类似 legacy 视觉提示）。
2. 当用户点击某个 Solution 卡片时，系统应当创建一个新 session（携带 `solution_id`）并跳转到 `/sol/<solution_id>/sess/<session_id>`。
3. 当用户点击某个 SessionTemplate 卡片时，系统应当沿用现有逻辑创建 session（携带 `template_id`）并跳转到现有 `/chat/<session_id>` 路由。
4. 当用户访问 `/sol/<solution_id>/sess/<session_id>` 时，前端应当根据该 Solution 的 `layout_type` 渲染对应布局；`layout_type` 未识别时 fallback 到 `default` 布局，并通过 `reportError` 在错误监控中显眼上报（不仅仅 console warn）。
5. 当用户在 Solution 会话内时，UI 应当不展示"切换到其他 Solution / Template"的入口。
6. _关联决策：D-14, D-15, D-16_

### 需求 9 - 文档约束

**用户故事：** 作为协作者（包括 Claude / Codex 这类编码 Agent），我希望项目文档明确告知 SessionTemplate 已废弃，避免误向其新增条目。

#### 验收标准

1. 当任何贡献者读取项目根 `CLAUDE.md` 或 `AGENTS.md` 时，应当在显著位置看到："`SessionTemplate` 已废弃，仅保留现有 `vibe_coding` 与 `ship_attack` 两个条目；禁止再新增 `SessionTemplate`，所有新顶层包必须以 Solution 形态实现。"
2. _关联决策：D-17_
