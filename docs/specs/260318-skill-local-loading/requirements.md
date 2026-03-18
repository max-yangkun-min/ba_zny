# 需求文档

## 简介

在 Pi Prototype 中实现 skill 的本地化加载机制。当前所有 skill 均通过远程 Skill Registry 按需获取，不在本地持久化。本需求要求将 skill 下载到 session 目录（`sessionDir/.blade/skills/`），并通过 pi-mono 的 `skillsOverride` 机制让智能体自动发现已下载的 skill。同时改造子智能体的 skill 注入方式，从直接注入 skill 内容改为通过 `<system-reminder>` 提示使用指定技能，由子智能体自行加载。

## 背景

- `DefaultResourceLoader` 配置了 `noSkills: true`，禁用了 pi-mono 的默认 skill 发现（包括向上回溯到 `~/.pi/agent/skills/` 等全局目录）
- pi-mono v0.59.0 不支持 `additionalSkillPaths`，但支持 `skillsOverride` 回调
- PLAN.yaml 中每个 step 有 `skill` 字段（显示名称），但没有 `skill_id`
- Skill ID 包含斜线（如 `org/skill-name`），不能直接作为目录名

## 需求

### 需求 1 - Skill 下载到 Session 目录

**用户故事：** 作为智能体系统，我想要将 skill 下载到 session 本地目录，以便智能体能通过 pi-mono 原生机制自动发现已下载的 skill

#### 验收标准

1. 系统应该将 skill 下载到 `sessionDir/.blade/skills/{sanitized_dir}/SKILL.md`，其中 `sanitized_dir` 是将 skill ID 中的 `/` 替换为 `____`（四个下划线）后的结果
2. SKILL.md 应包含符合 pi-mono 规范的 YAML frontmatter（`name`、`description`）和 skill 正文内容
3. 当 skill 包含 `[[references]]` 引用时，系统应该递归下载所有引用的子 skill 到同一目录
4. 递归下载应有深度限制（默认 6 层）和循环检测，防止无限递归

### 需求 2 - `download_skill` 工具

**用户故事：** 作为根智能体或子智能体，我想要通过 `download_skill` 工具手动下载 skill 到本地，以便在执行过程中按需获取新发现的 skill

#### 验收标准

1. `download_skill` 工具应接受 `skill_id` 参数
2. 当调用 `download_skill` 时，系统应该从 Skill Registry 获取 skill 内容并写入 `sessionDir/.blade/skills/`
3. 系统应该递归下载该 skill 引用的所有子 skill
4. 如果 skill 已存在于本地目录，系统应该跳过下载并返回提示
5. 根智能体和子智能体都应该能够使用此工具
6. 工具应返回下载的 skill 列表（包括递归下载的子 skill）

### 需求 3 - `confirm_plan` 自动下载

**用户故事：** 作为智能体系统，我想要在计划确认后自动下载所有涉及的 skill，以便执行阶段的子智能体能立即使用本地 skill

#### 验收标准

1. 当 `confirm_plan` 确认计划并进入执行阶段时，系统应该自动下载 PLAN.yaml 中所有 step 引用的 skill
2. 系统应该通过 step 的 `skill_id` 字段获取 skill ID（见需求 4）
3. 下载失败的 skill 不应阻塞整体流程，系统应该记录警告并继续
4. 已存在于本地的 skill 应该跳过

### 需求 4 - PLAN.yaml 增加 `skill_id` 字段

**用户故事：** 作为规划系统，我想要在 PLAN.yaml 的每个 step 中记录 `skill_id`，以便自动下载时能准确定位 skill

#### 验收标准

1. `PlanStep` 接口应该新增可选的 `skill_id` 字段（`string | undefined`）
2. PLAN.yaml 的 `write_plan` 工具描述应该引导智能体在规划阶段同时记录 `skill_id`
3. YAML 解析和验证逻辑应该支持读取 `skill_id` 字段
4. `confirm_plan` 自动下载时应该使用 `skill_id`（如存在），否则回退到用 `skill` 名称搜索匹配

### 需求 5 - 智能体创建时通过 `skillsOverride` 加载本地 Skill

**用户故事：** 作为智能体系统，我想要在创建智能体时自动加载 session 目录中已下载的 skill，以便智能体的 system prompt 中包含所有可用 skill 的 title 和 description

#### 验收标准

1. 创建智能体时，`DefaultResourceLoader` 应该使用 `skillsOverride` 回调扫描 `sessionDir/.blade/skills/` 目录
2. 扫描应读取每个子目录中的 `SKILL.md`，解析 frontmatter 提取 `name` 和 `description`
3. 构造的 `Skill` 对象应传递给 pi-mono，使其自动将 skill 概览注入 system prompt
4. 仍然保持 `noSkills: true`，确保不向上回溯加载其他目录的 skill

### 需求 6 - 子智能体 Skill 注入方式改造

**用户故事：** 作为子智能体，我想要通过 `<system-reminder>` 提示得知应使用的技能，然后自行决定如何加载，而非被动接收注入的完整 skill 内容

#### 验收标准

1. `makeChildAgentPrompt` 不再将完整 skill 内容注入 system prompt
2. 子智能体的第一条 User message 应该是任务内容
3. 任务内容后应附带 `<system-reminder>` XML 标签，提示子智能体使用指定技能（如 `<system-reminder>以上任务要求使用技能：{skillName}（ID: {skillId}）</system-reminder>`）
4. 子智能体可以通过本地 skill 发现（skillsOverride 已加载 title+description）了解可用 skill，并通过 `get_skill_content` 或 `load_skill` 获取详细内容
