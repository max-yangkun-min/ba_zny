> 会话模板机制及旧字段已退出；本文相关描述仅为历史设计，当前身份与升级方案见 [退出设计](../261012-remove-session-template-fields/design.md)。

# 需求文档：Skill Editor 统一入口 + SKILL.md 格式规范

## 简介

将 Skill Editor 现有的四入口（从业务成果导入/从流程文档导入/从历史任务提取/从头创建）合并为统一入口，同时建立 SKILL.md 的标准化格式规范，并通过 Write 工具的校验机制强制执行。

## 关键决策

- **D-01**: 四入口合并为单入口，landing 页面改为信息引导 + 文件上传 + 统一"开始创建"按钮
- **D-02**: 文件暂存在前端 File 对象中，点击"开始创建"后先创建 session 再上传到 sandbox
- **D-03**: SKILL.md 采用完整格式规范，执行流程部分强制使用 Mermaid flowchart
- **D-04**: 新增 WriteSkill 工具（或拦截 Write 对 SKILL.md 的写入），校验不通过直接拒绝写入，agent 必须修正后重试
- **D-05**: 三张信息卡复用现有四入口的配图（从中选三张）
- **D-06**: 后端四个 skill_editor template 合并为一个 `skill_editor` template，对应单一 prompt
- **D-07**: 创建 Built-in Skill 描述 SKILL.md 的格式规范，关联到 skill_editor session template

## 需求

### 需求 1 — 统一入口 Landing 页面

**用户故事：** 作为非技术用户，我想要一个简单明了的技能创建入口，不需要在四种模式中做选择，以便我能更快开始创建技能。

#### 验收标准

1. Landing 页面显示标题"创建新技能"
2. 页面包含三张信息卡（业务文档/流程文档/参考案例），每张卡片含配图、标题、描述、示例提示
3. 三张卡片为信息展示，不可点击触发不同入口
4. 页面底部有文件上传区域，支持拖拽上传和点击上传，显示"已有资料？拖拽文件到此处，或点击上传"
5. 上传区域下方显示支持的文件格式说明
6. 页面底部有统一的紫色渐变"开始创建 →"按钮
7. 页面仍然展示"开发中技能"列表（保留 resume 功能）
8. 配图从现有 `/images/skill-editor/` 目录中选取三张复用

### 需求 2 — 文件上传与 Session 创建流程

**用户故事：** 作为用户，我想在创建技能之前就上传参考资料，以便 AI 能立即分析我的文件。

#### 验收标准

1. 用户可以在 landing 页上传一个或多个文件，文件暂存在前端 File 对象中
2. 上传区域展示已选文件列表（文件名 + 大小），支持移除已选文件
3. 点击"开始创建"时：先创建 session（template_id = `skill_editor`），然后将暂存的文件上传到新 session 的 sandbox
4. 如果没有选择文件，点击"开始创建"也能正常创建空 session
5. 文件上传期间显示加载状态，上传完成后跳转到 skill editor 页面
6. 跳转后自动发送初始消息触发 agent 开始工作

### 需求 3 — 后端 Template 合并

**用户故事：** 作为开发者，我想要一个统一的 skill_editor template 替代四个分散的 template，以便简化后端逻辑。

#### 验收标准

1. 新增 `TemplateId.SKILL_EDITOR`（值为 `"skill_editor"`），替代原有四个 skill_editor 相关的 TemplateId
2. 合并四个 prompt 为一个统一的 prompt，覆盖所有创建场景（从文件导入、从文档导入、从历史提取、从头创建）
3. 保留 `init_skill_editor_workspace()` 初始化 hook
4. 保留 `extra_tools`：`builtin:ListSessions` 和 `builtin:GetSessionHistory`（统一 prompt 需要覆盖历史提取场景）
5. 旧的四个 TemplateId 保留在 `LEGACY_ENTRY_TYPE_TO_TEMPLATE_ID` 映射中，指向新的 `skill_editor`，确保向后兼容
6. 前端 session schema 中的 `SkillEditorTemplateId` 类型收敛为单一值

### 需求 4 — SKILL.md 格式规范

**用户故事：** 作为 agent 开发者，我想要一个标准化的 SKILL.md 格式，以便前端能可靠地解析和可视化技能内容。

#### 验收标准

1. SKILL.md 包含以下标准化模块（均以 `##` 标题开头）：

   | 模块 | 标题 | 必选 | 说明 |
   |------|------|------|------|
   | YAML frontmatter | `---` | 是 | 必须包含 `name` 和 `description` |
   | 何时使用 | `## 何时使用` | 是 | 描述技能的适用场景和触发条件 |
   | 前置条件 | `## 前置条件` | 否 | 列出执行前需要满足的条件 |
   | 执行流程 | `## 执行流程` | 是 | 必须包含一个 `mermaid flowchart` 代码块 |
   | 注意事项 | `## 注意事项` | 否 | 警告、限制、特殊处理规则 |
   | 工具说明 | `## 工具说明` | 否 | 描述技能使用的工具及参数 |
   | 产物规范 | `## 产物规范` | 否 | 描述技能执行后的输出物格式 |

2. 执行流程部分的 Mermaid 代码块必须使用 `flowchart TD`（或 `flowchart LR`）语法
3. Mermaid flowchart 中支持菱形节点（`{条件判断?}`）表示条件分支
4. 格式规范作为 Built-in Skill 的内容，关联到 `skill_editor` session template

### 需求 5 — Write 工具 SKILL.md 校验

**用户故事：** 作为系统，我想在 agent 写入 SKILL.md 时自动校验格式，以确保产出的 SKILL.md 始终符合规范。

#### 验收标准

1. 当 agent 通过 Write 工具写入 `skill_data/SKILL.md` 时，触发格式校验
2. 校验规则：
   - YAML frontmatter 存在且包含非空的 `name` 和 `description`
   - 存在 `## 何时使用` section
   - 存在 `## 执行流程` section
   - 执行流程 section 内包含至少一个 ` ```mermaid ` 代码块
   - Mermaid 代码块以 `flowchart` 关键字开头
3. 校验不通过时，拒绝写入并返回具体错误信息（哪条规则不满足）
4. 校验通过时正常写入，并在返回信息中附带解析摘要（类似 Write Plan 的反馈）
5. Edit 工具编辑 SKILL.md 时同样触发校验，校验不通过则回滚编辑

### 需求 6 — Built-in Skill Editor Skill

**用户故事：** 作为 agent，我需要一个 built-in skill 来指导我如何正确编写 SKILL.md，以便我产出的格式始终符合规范。

#### 验收标准

1. 创建 built-in skill，内容描述 SKILL.md 的完整格式规范和编写指南
2. 包含 SKILL.md 的模板示例，展示每个 section 的标准写法
3. 包含 Mermaid flowchart 的编写指南（条件分支、并行、子图等语法）
4. 该 skill 关联到 `skill_editor` session template 的 `skill_ids` 字段
5. Agent 在 skill editor session 中可以通过 GetSkillContent 读取此 skill
