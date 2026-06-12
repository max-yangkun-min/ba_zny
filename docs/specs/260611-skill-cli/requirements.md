# 需求文档：Skill 调用全面 CLI 化

## 简介

当前智能体使用一个技能需要最多 4 次 LLM 工具调用（SearchSkills → GetSkillContent → ListSkillTools → LoadSkillTools），且加载后还要等下一轮才能调用技能内的 LangChain 工具。本需求将 skill 的**全生命周期**（发现、读取、工具列举、工具执行）迁移到 Blade CLI（沙盒内 `blade skill` 命令组），从 LLM 工具列表中彻底删除全部 5 个 skill 工具。

收益：

- 典型路径压缩为 **1 次 Bash 调用**（`blade skill use <id>` 同时返回技能全文 + 全部工具 schema）
- 工具列表更精简（少 5 个常驻工具，降低每轮 token 与心智负担）
- 删除「动态工具注入 loop」整条旁路机制（skill 部分），架构显著简化
- 与 memory / session / deploy 的 CLI 化方向一致

## 关键决策

| 编号 | 决策 |
|------|------|
| D-01 | 删除全部 5 个 skill LLM 工具（SearchSkills / GetSkillContent / ListSkillTools / LoadSkillTools / RunSkillTool），`SkillToolProvider` 整体移除，skill 全生命周期由 Blade CLI 承担 |
| D-02 | 新增 `blade skill` 命令组：`search`（关键词/语义搜索）、`use`（读取技能：返回 SKILL.md 全文 + 全部 LangChain 工具的 name/description/参数 schema）、`run`（执行技能内的 LangChain 工具） |
| D-03 | `blade skill run` 中 CLI 只做薄客户端：CLI → REST → host 编排执行。**工具实际仍在沙盒内运行**（与现状一致），依赖安装与缓存、skill 级环境变量注入、`sandbox_type` 适配全部复用现有机制，Go 侧不重新实现 |
| D-04 | `blade skill use` 保留 `GetSkillContent` 的两个现有隐藏行为：(a) 技能不在会话目录时自动从 registry 下载到会话目录；(b) ship-attack 模板会话首次使用技能时自动绑定该技能并把会话名改为技能名（其他模板不受影响） |
| D-05 | 动态工具注入机制**整体删除**：含 skill 路径（`LoadSkillTools` → `load_dynamic_tools`）与 MCP mid-turn 注入（`tool_host/mcp.py` + chat_hooks 钩子 + `MutableLoopToolRegistry`/`DynamicToolEntry`）。MCP 的使用方式已改为沙盒内 mcp2cli，host 注入链路废弃 |
| D-09 | 记忆的技能归因不再由系统扫描推断（删除 `detect_skill_from_messages` / `detect_latest_skill_for_injection`）：写记忆时由智能体通过 `blade memory write --skill` 自填归属（参数已存在），提示词中提醒 |
| D-06 | 重写 `DEFAULT_SKILL_GUIDANCE_PROMPT`：技能工作流改为 CLI 用法（本文档确认即视为提示词修改许可） |
| D-07 | 前端不为 `blade skill` 命令做专门美化：Bash 工具展示已基于意图描述；同步清理旧 skill 工具名的硬编码（display-utils 映射、折叠隐藏集、case 分支等） |
| D-08 | 更新内置技能 `blade-cli` 的 SKILL.md 命令矩阵，纳入 `blade skill` 命令组 |

## 需求

### 需求 1 - 技能发现与读取一步完成

**用户故事：** 作为智能体，我想要通过一条命令拿到技能的完整内容和可用工具，以便用最少的轮次开始干活。

#### 验收标准

1. 当智能体执行 `blade skill use <skill_id>` 时，CLI 应该返回该技能的 SKILL.md 全文、描述、技能树（子技能引用），以及全部 LangChain 工具的 name、description 和参数 schema
2. 当传入的 `<skill_id>` 在已安装技能中不存在时，`blade skill use` 应该自动按其作为查询词搜索，命中唯一高置信结果时直接读取该技能，否则返回候选列表供选择
3. 当智能体执行 `blade skill search <query>` 时，CLI 应该返回匹配技能的 skill_id、display_name、description 列表（本地 + 远程 registry，与现有 SearchSkills 范围一致）
4. 当技能不在会话目录时，如果 registry 中存在，那么服务端应该自动下载到会话目录（三层回源行为与现有 GetSkillContent 一致）
5. 当 `blade skill use` 成功读取技能时，服务端应该触发 `on_first_skill_use` 回调（首次使用绑定语义不变）
6. 当输出过长时，CLI 应该支持 `--json` / `--jq` 裁剪（与其他 blade 命令一致）

### 需求 2 - 技能工具经 CLI 执行

**用户故事：** 作为智能体，我想要直接通过 CLI 执行技能内的 LangChain 工具，以便不依赖工具列表注入、不用等下一轮。

#### 验收标准

1. 当智能体执行 `blade skill run <skill_id> <tool_name> --args '<json>'` 时，CLI 应该调用服务端执行该 LangChain 工具并返回结果
2. 当工具执行时，服务端应该复用现有执行机制：依赖安装（requirements.txt）、沙盒运行、skill 级环境变量注入，行为与现有 RunSkillTool 内核一致
3. 当 `--args` 不是合法 JSON 或缺少必填参数时，CLI/服务端应该返回明确的参数错误（退出码 2），并附带该工具的参数 schema 提示
4. 当工具执行失败时，CLI 应该按现有错误分类返回退出码（服务错 5 / 网络错 6）
5. 当未先 `use` 该技能就直接 `run` 时，服务端应该自动完成技能解析后执行（不再强制「必须先列举」的校验）

### 需求 3 - 移除 skill LLM 工具与动态注入

**用户故事：** 作为开发者，我想要彻底删除 skill 工具及其旁路机制，以便工具列表精简、代码更简单。

#### 验收标准

1. 当智能体启动任意会话时，工具列表中不应该出现 SearchSkills / GetSkillContent / ListSkillTools / LoadSkillTools / RunSkillTool
2. 当删除完成后，`host/tool_host/skill.py` 中的 `SkillToolProvider`、动态工具注入机制（`MutableLoopToolRegistry`/`DynamicToolEntry`/`_LoadedSkillToolProvider`）以及 MCP 注入链路（`tool_host/mcp.py`、chat_hooks 的 MCP 钩子、SKILL.md frontmatter 的 `mcp:` 解析）应该被移除
3. 当删除完成后，记忆系统不再扫描消息推断技能归属；`blade memory write --skill` 路径保持可用
4. 当系统构建提示词时，技能使用指引应该描述 `blade skill` CLI 工作流，不再引用已删除的工具名
5. 当用户通过 @skill mention（`/skillName` 文本）提及技能时，智能体应该按提示词指引执行 `blade skill use <skillName>`

### 需求 4 - 前端与文档对齐

**用户故事：** 作为业务用户，我想要在界面上继续看到清晰的执行过程，以便理解智能体在做什么。

#### 验收标准

1. 当智能体执行 `blade skill` 命令时，前端应该按现有 Bash 意图展示机制显示该步骤（不新增专门卡片）
2. 当清理完成后，前端中针对 5 个旧 skill 工具名的硬编码（display-utils 别名映射与摘要模板、AgentLoopBlock 折叠隐藏集、ToolCallBlock/CompactionCard 的 case 分支、SkillStatusBar 相关统计）应该被移除或改造，历史会话回放不报错
3. 当更新完成后，内置技能 `blade-cli` 的 SKILL.md 应该包含 `blade skill` 命令矩阵与典型用法示例
4. 当历史会话中包含旧 skill 工具调用记录时，前端回放应该降级为通用工具展示，不崩溃

## 范围外

- mcp2cli 本身的功能与镜像预装（已存在）
- 存量技能 SKILL.md 中 `mcp:` 声明向 mcp2cli 用法的内容迁移（技能作者责任，可提 issue 跟踪）
- skill 上传 / resync 等管理类路由
- 前端对 blade 命令的专门美化卡片
- 旧会话历史数据迁移（仅要求回放不崩溃）
