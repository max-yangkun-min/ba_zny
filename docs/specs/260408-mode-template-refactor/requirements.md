> 会话模板机制及旧字段已退出；本文相关描述仅为历史设计，当前身份与升级方案见 [退出设计](../261012-remove-session-template-fields/design.md)。

# 需求文档：Mode + SessionTemplate 架构重构

## 简介

当前 mode/policy/tool filter 机制职责分散，理解成本高。entry_type 作为框架层概念为 Skill Editor 一个产品场景服务，过重。本次重构将这些机制收敛为两个正交概念：**SessionTemplate**（会话模板，创建时确定）和 **ModeSpec**（运行模式，运行时可切换），并简化 prompt 拼装逻辑。

## 关键决策

- **D-01**: SessionTemplate ID 和 ModeSpec ID 使用 Python `StrEnum` / TypeScript 字面量联合类型，避免字符串匹配错误
- **D-02**: 历史事件从 `planning_enter/planning_exit` 二元标记改为通用 `mode_change` 事件（`{kind: "mode_change", data: {from: "...", to: "..."}}`），支持未来任意 mode 切换
- **D-03**: entry_type 概念完全移除，用 `template_id` 替代，前后端全链路替换
- **D-04**: prompt 拼装从 8 层 priority 系统简化为固定顺序拼接
- **D-05**: 工具过滤从三层冗余（ModePolicy → chat.py subset → agent_loop allowed_tools）简化为一层（scoped_registry），删掉 agent_loop 中的 allowed_tools 二次检查
- **D-06**: `sync_builtin_skills()` 不再每次 `chat()` 调用，改为 session 创建时按 template 加载一次
- **D-07**: Skill Editor 不再是框架层特殊处理，只是一个 SessionTemplate 定义

## 需求

### 需求 1 — SessionTemplate 会话模板

**用户故事：** 作为开发者，我想要通过声明式模板定义不同的会话场景（如普通对话、技能编辑器），以便新增场景时不需要修改框架代码。

#### 验收标准

1. 系统应该提供 `SessionTemplate` 数据结构，包含：id（枚举值）、title、default_mode、skill_ids、prompt、init_hooks
2. 当创建 session 时传入 `template_id`，系统应该加载对应模板，预装指定技能，注入模板提示词
3. 当 `template_id` 不在已注册模板中时，系统应该返回错误
4. 当 Skill Editor 场景创建 session 时，如果传入 `template_id="skill_editor_extract_history"`，系统应该预装 skill-writing 相关技能并初始化 skill_data 目录结构

### 需求 2 — ModeSpec 运行模式

**用户故事：** 作为用户，我想要在工作过程中切换规划模式和执行模式，以便灵活控制智能体的行为边界。

#### 验收标准

1. 系统应该提供 `ModeSpec` 数据结构，包含：id（枚举值）、title、prompt、tool_filter、model_override、pause_on_tools、max_turns
2. 当用户切换到 planning mode 时，系统应该只允许使用 ModeSpec 定义的工具子集
3. 当用户切换到 executing mode 时，系统应该允许使用全部工具
4. 当切换 mode 时，系统应该写入通用 `mode_change` 历史事件
5. 当 mode 切换后下一轮 chat 开始时，系统应该使用新 mode 的 prompt 和工具集

### 需求 3 — Prompt 拼装简化

**用户故事：** 作为开发者，我想要 prompt 拼装逻辑简单直观，以便理解和维护系统行为。

#### 验收标准

1. 系统应该按固定顺序拼接 prompt：base → template.prompt → mode.prompt → skills_summary → memory → date_reminder
2. 系统不再使用 PromptLayer priority 系统
3. 当 mode 或 template 变化时，prompt 应该自动反映变化（不需要额外逻辑）

### 需求 4 — 工具过滤简化

**用户故事：** 作为开发者，我想要工具过滤逻辑只有一条路径，以便理解哪些工具在什么条件下可用。

#### 验收标准

1. 当 mode 定义了 tool_filter 时，`chat()` 应该通过 `ToolRegistry.subset()` 生成 scoped_registry，作为唯一的过滤层
2. `agent_loop` 不再接收 `allowed_tools` 参数做二次检查
3. `resolve_loop_params()` 方法应该被移除

### 需求 5 — entry_type 全链路替换

**用户故事：** 作为开发者，我想要用统一的 template_id 替代 entry_type，以便框架层不再为特定产品场景做特殊处理。

#### 验收标准

1. 后端 `SessionInfo.entry_type` 字段应该改为 `template_id`
2. SQLite 数据库列名从 `entry_type` 迁移为 `template_id`
3. REST API 的 `entry_type` 参数改为 `template_id`
4. 前端 schema、API client、SkillsPage 同步更新
5. `entry_types.py` 文件应该被删除
6. `chat.py` 和 `prompt.py` 中所有 `is_skill_editor_entry_type` 特判分支应该被移除

### 需求 6 — 历史事件格式统一

**用户故事：** 作为开发者，我想要 mode 切换使用通用的事件格式，以便未来新增 mode 时不需要新增事件类型。

#### 验收标准

1. mode 切换应该写入 `{kind: "mode_change", data: {from: "...", to: "..."}}` 事件
2. 前端 socket.ts 和 projection 组件应该解析 `mode_change` 事件（替代 `planning_enter/planning_exit`）
3. `ModeManager.get_mode()` 应该从最后一条 `mode_change` 事件推导当前 mode
4. planning_exit 时的 plan_status、planning_summary 事件保持不变（这些是业务数据，不是 mode 机制）

### 需求 7 — engine.py 拆分与文件行数 CI 检查

**用户故事：** 作为开发者，我想要每个 Python 文件都控制在 900 行以内，并通过 CI 自动检查，以便保持代码可维护性。

#### 验收标准

1. `engine.py` 应该从 1014 行拆分到 900 行以下
2. GitHub Actions CI 应该在 PR 合并检查中验证所有 Python 源码文件不超过 900 行
3. 拆分不应改变外部 API（Engine 类的公开方法签名不变）

### 需求 8 — 文档与架构图更新

**用户故事：** 作为开发者，我想要文档和架构图反映最新的 Mode + Template 架构，以便新成员快速理解系统。

#### 验收标准

1. `docs/diagrams/` 下的 D2 架构图应该更新为新架构（SessionTemplate、ModeSpec 替代 ModePolicy、entry_type）
2. `CLAUDE.md` 应该更新架构描述、关键约定、当前优先级
3. 如果存在 `README.md` 或 `AGENTS.md`，也应该同步更新

### 需求 9 — 数据库自动迁移

**用户故事：** 作为运维人员，我想要数据库迁移在应用启动时自动执行，以便生产环境和同事的开发环境不会因为数据库 schema 变更而崩溃。

#### 验收标准

1. `entry_type` → `template_id` 的 SQLite 迁移应该在 `SessionIndex` 初始化时自动执行
2. 迁移应该是幂等的（可重复执行不出错）
3. 旧 `entry_type` 列保留不删（支持回滚到旧版本）
4. 旧数据自动回填为对应的 `template_id`，未映射的行回填为 "default"
