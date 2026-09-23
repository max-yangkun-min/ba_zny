---
name: solution_generate_guide
description: "帮助用户把业务场景制作成可复用 Solution 的指南"
summary: "制作 Solution"
---

## 何时使用

当用户想创建、修改、完善或发布一个 Solution 时，使用本指南。

- 先理解业务问题再动手；用业务语言沟通，每次只问一个关键问题。
- 会话已备好 `solution_name/`，不要要求用户再初始化目录。
- 产物只写入 `solution_name/`（尤其是 `solution.yaml`），不要写到工作区根目录或其它路径。
- **禁止重命名 `solution_name/` 目录**。即使 `solution.yaml` 里的 `id` 与目录名不同，也必须保持目录名为 `solution_name`。后端和前端均依赖这个固定名称。

## Solution 核心概念

- **Solution**：可复用的业务解决方案包，包含 AI 角色定义、内置技能和配置
- **BizRole**：业务角色，定义 AI 的身份、提示词和初始行为
- **LayoutType**：布局类型，决定 Solution 的界面形态（default/skill-editor/blade-coa）
- **Role ↔ Skill 约束**：`roles/<role_id>/role.yaml` 的 `local_skills` / `imported_skills` 决定该角色可用的角色级技能；未声明的本地技能不会自动对该角色可用，关系图谱也按声明展示。

## 工作流程

```mermaid
flowchart TD
    A[tree 确认 solution_name 结构] --> B[理解用户需求]
    B --> C[编写 solution.yaml]
    C --> D[编写 roles 下 AGENTS.md.j2]
    D --> E[添加 skills 下 SKILL.md]
    E --> F[验证并说明待确认点]
```

0. **前置自动流程**：工作目录中已初始化空白 Solution 模板。开始任何任务前，先运行 `tree -L 3 .` 确认结构，在 `solution_name/` 基础上修改。

1. **理解需求**
   - 询问这个 Solution 想帮用户解决什么问题。
   - 如果用户上传了文件，先阅读文件，提取其中的场景、目标用户、核心功能。
   - 如果用户提到从历史协作中提取，先查看相关历史，再总结可复用场景。

2. **梳理 Solution 架构**
   - 明确目标用户：这个 Solution 给谁用。
   - 识别核心场景：用户主要用这个 Solution 做什么。
   - 决定布局类型：default（通用）、chat-preview（对话+预览）、chat-only（纯对话）、solution-app（任务应用）、custom（专属动态界面）、skill-editor（技能编辑）、blade-coa（COA）
   - 确定初始模式：planning（先规划）或 executing（直接执行）

3. **编写 `solution_name/solution.yaml`**
   - 必须包含：id、name、version、layout_type
   - layout_type 必须为合法布局类型之一
   - initial_mode 必须为：planning 或 executing 之一
   - roles 至少包含一个角色 ID
   - `solution.yaml` 的 `layout_type` 是默认值；如果 `roles/<role_id>/role.yaml` 写了 `layout_type`，角色级配置会覆盖它

4. **编写角色提示词**
   - 根据角色定义编写 `solution_name/roles/<role_id>/AGENTS.md.j2`
   - 使用 Jinja2 模板语法
   - 定义清晰的角色身份和职责
   - 说明工作流程和注意事项
   - 根据需要编写 `solution_name/roles/<role_id>/role.yaml`；不要无意义写死 `layout_type: default`，否则后续把 Solution 改为 `custom` 时会被该 role 覆盖

5. **添加内置技能（可选）**
   - 如需内置技能，创建 `solution_name/skills/<skill_id>/SKILL.md`
   - **必须严格遵循下面的「SKILL.md 格式规范」**：frontmatter 用 `---` 包裹、必填章节齐全、`## 工作流程` 内必须有 Mermaid flowchart。
   - 写完后按「验证清单」过一遍，少任何一条都不要提交。

6. **验证产物**
   - 文件写完后必须运行 `blade solution validate`，由 Blade Agent Server 严格加载当前 `solution_name/`。
   - 如果命令失败，按错误提示修正并重跑，直到明确显示“校验通过”。写入成功或 YAML 能解析不代表完整 Solution 合法。
   - 最后向用户说明校验结果、Solution 的使用场景、核心功能和剩余待确认点。

## 角色如何声明可用技能

> 目标：通过 `roles/<role_id>/role.yaml` 控制某个角色能使用哪些技能，并让关系图谱准确展示 **Role → Skill** 关系。

### 1) 本地技能必须声明给角色

把 `SKILL.md` 放到 `solution_name/skills/<skill_id>/` 只是在 Solution 中定义了这个技能；要让某个角色在会话中使用它，必须在该角色的 `role.yaml` 中声明 `local_skills`。

在 `solution_name/roles/<role_id>/role.yaml` 里维护三个列表：

- `local_skills`：指向本 Solution 内 `solution_name/skills/<skill_id>/` 的技能（通常写 skill_id）
- `prefill_skills`：从该角色已经可用的 Skill 中选择少量关键项，在首次运行时直接提供正文；普通 Skill 不会自动预加载
- `imported_skills`：指向从 BladeHub 导入的技能（通常写其 skill_id；如果你有全局命名规范，也可写 org/skill_id）

```yaml
id: default
name: 默认角色
version: 0.1.0
description: "默认角色 — 负责处理所有用户请求，根据场景委派给具体技能"
initial_mode: executing
local_skills:
  - contract_review
  - risk_check
imported_skills: []
```

该角色只能使用 `local_skills`、`imported_skills` 和 Solution 级共享导入中声明的技能；未列出的本地技能不会对该角色可用。关系图谱也会按声明绘制角色→技能连线。

### 2) Solution 级导入适合所有角色共享的外部技能

如果某个外部技能要对 Solution 内所有角色可用，可以写在 `solution.yaml` 顶层的 `imported_skills`；如果只给某个角色使用，写在对应 `role.yaml` 的 `imported_skills`。

## 角色如何继承和覆盖布局

布局类型按角色运行时解析：

- `solution.yaml` 的 `layout_type` 是 Solution 默认布局。
- `roles/<role_id>/role.yaml` 的 `layout_type` 是角色级覆盖。
- 如果 role 不写 `layout_type`，该 role 继承 `solution.yaml`。
- 如果 role 写了 `layout_type`，即使值是 `default`，也会覆盖 `solution.yaml` 的 `custom`。

因此：

- 新建普通 Solution 时，role 可以不写 `layout_type`，让它继承 solution 默认布局。
- 更新某个 Solution 的布局时，必须检查目标 role 是否已有 `layout_type`。
- 启用动态专属 layout 时，目标 role 必须明确写 `layout_type: custom`，不能只改 `solution.yaml`。

### 3) 技能之间的引用（可选，但建议）

如果某个技能需要引用、阅读或执行其它技能，在 `SKILL.md` 中明确写出目标 Skill ID。关系图谱会据此画出 **Skill → Skill** 的“引用”边：

- 本地 Skill：从 `<available_skills>` 找到目标 ID，直接读取 path
- Hub Skill：`blade hub skill search/install/use`
- 工具型 Skill：使用 mcp2cli 调用其 MCP 工具

建议在技能工作流中明确“什么时候使用 xxx-skill”，让图谱更符合真实执行路径。

## Solution 级共享资源（关系图谱「资源」列）

跨技能共享的文件放在 `solution_name/` 根目录下（任选其一或多个）：

- `data/` — 业务数据、JSON 配置等
- `resource/` — 工具/数据源/知识库等资源定义
- `references/` — 参考文档、知识库摘录

关系图谱会递归扫描这些目录（不限于 JSON）。单个技能私有的配置仍放在 `skills/<skill_id>/resource/`，不会出现在图谱资源列。

若 `SKILL.md` 正文引用了根目录资源路径，后端会记录技能→资源关联。

## `solution.yaml` 最小结构

`manifest_version` 是必填字段，当前固定写 `3`。

```yaml
manifest_version: 3
id: my-solution
name: 我的解决方案
version: 0.1.0
description: 用一句话说明这个 Solution 解决什么业务问题
layout_type: default
initial_mode: executing
roles:
  - default
```

## `solution.yaml` 完整结构

```yaml
manifest_version: 3
id: my-solution
name: 我的解决方案
version: 0.1.0
description: 用一句话说明这个 Solution 解决什么业务问题
layout_type: default  # default | chat-preview | chat-only | solution-app | custom | skill-editor | blade-coa
initial_mode: executing  # planning | executing
skill_tools_enabled: true  # 是否启用技能工具
roles:                    # 至少一个角色
  - default
data:  # 可选的业务数据
  key: value
```

## `AGENTS.md.j2` 示例结构

```jinja2
你是[实际角色名称]，帮助用户完成特定任务。

当前会话（可选）：{{ session.id }}

## 你的身份

[描述 AI 的角色和职责]

## 工作流程

1. 第一步
2. 第二步
3. 第三步

## 注意事项

- 注意点1
- 注意点2
```

## YAML 规则

- `solution.yaml` 必须能被 YAML 解析。
- `id` 使用英文字母、数字和连字符，不能包含空格。
- `name` 使用中文名称，清晰表达解决方案内容。
- `layout_type` 必须为合法值：default、chat-preview、chat-only、solution-app、custom、skill-editor、blade-coa。
- `initial_mode` 必须为合法值：planning、executing。

## Jinja2 模板变量

- `{{ session.id }}`：当前会话 ID，可按需写入提示词

## `SKILL.md` 格式规范（**所有内置技能必须严格遵守**）

> AI 在「工作区制作」Tab 通过对话直接写 `solution_name/skills/<skill_id>/SKILL.md` 时，
> **必须按本规范输出**。后端虽能容忍宽松格式（漏 `---` 也能解析），
> 但**可视化面板 / 关系图谱会因此缺数据**，所以不要依赖宽松兜底。

### 1. frontmatter 必须用 `---` 包裹

**正确写法**：

````markdown
---
name: 我的技能
description: "一句话说明何时使用这个技能"
summary: "简短的展示名称（关系图谱上展示用）"
---
````

**绝对不要**：

```markdown
name: 我的技能          # ❌ 漏了 ---
description: ...
summary: ...
```

- `name`：人类可读的技能标题，与目录名 `skill_id` 分开；`summary` 是关系图谱上的简短展示名
- `description`：**必须单行字符串**。一行写完，不要用 `>-` block scalar 跨多行。
  原因：前端展示卡片的第二行取的就是 description 的字面值，跨行写法（包括 `>-`、`|`、`>`）会让关系图谱、技能管理卡片的描述栏出现奇怪行为（截到 `>-` 标记、空字符串或多行渲染混乱）。

  ✅ 推荐：
  ```yaml
  description: "当用户起草合同时使用本技能生成合同初稿"
  ```

  ✅ 不含特殊标点的简单情况：
  ```yaml
  description: 起草企业常用合同类型，含采购、销售、服务、租赁
  ```

  ❌ 禁止：
  ```yaml
  description: >-
    当用户需要处理多步骤流程时使用本技能。
    涉及文件读取、批量处理、外部 API 调用。
  ```

  实在需要表达更长的描述（>120 字），拆成两句：一句放 `description`，补充信息放 `## 何时使用` 章节里。
- `summary`：单行短句（建议 ≤30 字），仅在关系图谱 / BladeHub 商店里展示用。

### 2. 必须包含的章节（按顺序）

| 章节 | 必填 | 用途 |
|------|------|------|
| `## 何时使用` | ✅ | 触发场景，前端识别成「purpose」分类 |
| `## 工作流程` | ✅ | **必须含 Mermaid flowchart**，前端识别成「steps」分类 |
| `## 输入要求` | 推荐 | 前端识别成「prerequisites」 |
| `## 输出要求` | 推荐 | 前端识别成「outputs」 |
| `## 注意事项` | 推荐 | 前端识别成「warnings」 |
| `## 验证方式` | 可选 | 验收标准 |

不要自创章节名（"技能说明"、"核心功能"、"使用场景" 等），可视化面板识别不到会归类为"未分类"。

### 3. `## 工作流程` 内必须有 Mermaid

**正确写法**：

````markdown
## 工作流程

```mermaid
flowchart TD
    A[接收用户输入] --> B[解析输入]
    B --> C[执行核心逻辑]
    C --> D[返回结果]
```

1. 接收用户输入并校验格式。
2. 解析输入并准备上下文。
3. 执行核心逻辑。
4. 整理结果并返回。
````

**禁止**：

- `flowchart foo` 之类自定义方向名（必须用 `TD` / `TB` / `LR` / `RL` / `BT` 之一）
- `sequenceDiagram` / `graph foo` / `pie` 等其他图表类型
- 工作流程章节里不放 Mermaid、只写编号步骤（关系图谱会渲染失败）

### 4. 完整示例（**直接照抄这个模板**）

````markdown
---
name: contract-template
description: "当用户需要起草采购、销售、服务、租赁、劳动合同等常见合同时，触发此技能从模板库快速生成合同初稿。"
summary: "合同模板库"
---

## 何时使用

- 用户说"帮我起草一份采购合同" / "用模板生成销售合同" 这类请求时。
- 起草人需要在已有标准模板基础上做字段填充时。

## 输入要求

- 合同类型（采购 / 销售 / 服务 / 租赁 / 劳务 / 合作 / 保密 / 借款等）。
- 双方主体信息（甲方、乙方名称 + 统一社会信用代码）。
- 关键金额、履行期限、签约地点。
- 特殊条款需求（可选，例如违约金比例、知识产权归属）。

## 工作流程

```mermaid
flowchart TD
    A[用户提出合同起草需求] --> B[识别合同类型]
    B --> C[加载对应模板]
    C --> D[收集必填字段]
    D --> E[填充模板生成初稿]
    E --> F[返回合同初稿 + 待确认点]
```

1. 识别用户要求的合同类型，加载对应的标准模板。
2. 收集合同双方主体、金额、期限等必填字段；缺一项就追问。
3. 按模板填入字段，生成合同初稿。
4. 列出剩余待确认点（例如特殊条款、附件清单），交回用户确认。

## 输出要求

- 完整 Markdown 格式的合同正文，包含标题、编号、双方信息、全部条款、签署栏。
- 同时输出一份"待确认事项清单"（哪些字段用了占位、哪些特殊条款需要法务补）。

## 注意事项

- 生成的合同为初稿，必须经法务审查员 review 后才能进入审批流程。
- 行业特殊条款（建筑、医疗、金融）需要额外确认是否在模板覆盖范围。
- 模板版本会随法规更新，引用前确认是最新版本。

## 验证方式

- 用户能在不追问的情况下独立填完必填字段 → 模板覆盖完整。
- 法务审查员能直接在初稿上修订，不需大改结构 → 模板条款质量合格。
````

### 5. 修改现有 skill 时的硬约束

- **不能去掉 `---`**：哪怕只改一个字段，frontmatter 包裹符也必须保留。
- **不能删除 Mermaid**：可视化依赖它，删了关系图谱会断。
- **章节改名要同步改前端识别映射**：自创章节名前端会归"未分类"，要么用标准名要么让用户接受未分类样式。

## 验证清单

- `solution_name/solution.yaml` 存在，并包含有效配置。
- `id`、`name`、`version`、`layout_type` 非空且格式正确。
- `layout_type` 为合法值之一。
- `initial_mode` 为合法值之一。
- `roles` 至少包含一个角色 ID。
- 如有 `AGENTS.md.j2`，语法正确（使用 Jinja2）。
- **如有内置 skill**：每个 `solution_name/skills/<id>/SKILL.md` 必须满足：
  - frontmatter 用 `---` 包裹，含 `name` + `description`
  - 含 `## 何时使用` 和 `## 工作流程` 两个必填章节
  - `## 工作流程` 内含合法 Mermaid flowchart（`flowchart TD/LR/TB/RL/BT` 之一打头）
  - 章节名使用规范名（何时使用 / 工作流程 / 输入要求 / 输出要求 / 注意事项 / 验证方式）
