# 需求文档

## 简介

构建一个全 TypeScript 的多智能体编排原型（代号 Pi Prototype），使用 `@mariozechner/pi-coding-agent` 的 AgentSession 作为智能体运行时，验证"技能树驱动 + 文件协作"的多智能体架构。原型代码放在 `houston/pi-prototype/` 目录下，不修改现有代码。

## 需求

### 需求 1 - 端到端作战筹划

**用户故事：** 作为军事筹划人员，我想要输入一个作战筹划 prompt，系统自动按技能树拆分任务、分派子智能体执行，以便高效完成复杂的多阶段筹划任务。

#### 验收标准

1. 当用户输入以下 prompt 时，系统应该启动根智能体并完成完整筹划流程：
   > 使用通用作战筹划，请根据通用三阶段五步骤作战筹划流程，规划攻占岛屿的作战计划。按照五个阶段（态势获取与分析、方案拟制、推演评估与决心、计划制定、执行监控）依次完成完整筹划，输出各阶段报告和最终作战计划。
2. 系统应该使用 MiniMax 2.5 作为 LLM
3. 各阶段报告应该独立产出到子智能体的工作目录中
4. 最终应该汇总为完整的作战计划文档

### 需求 2 - 多智能体编排

**用户故事：** 作为系统使用者，我想要智能体能够自动拆分任务并分派给子智能体，以便并行或串行地完成复杂任务。

#### 验收标准

1. 当根智能体调用 `spawn_agent` 时，系统应该创建一个新的 AgentSession 作为子智能体
2. `spawn_agent` 应该支持 `blocking=true`（同步等待完成）和 `blocking=false`（异步立即返回）两种模式
3. 每个子智能体应该拥有唯一 ID（格式：`{index}_{skill简称}_{随机hex}`），避免同一 skill 多次 spawn 无法区分
4. 子智能体应该能够递归 spawn 孙智能体（多层嵌套）
5. 不是每个 skill 都需要 spawn 子智能体，由智能体根据任务复杂度自行判断

### 需求 3 - 子智能体文件协作（Planning with Files）

**用户故事：** 作为根智能体或用户，我想要实时了解子智能体的执行进度和发现，以便监控和干预任务执行。

#### 验收标准

1. 子智能体的系统提示词中应该包含 Planning with Files 的完整工作说明（类似 SKILL.md），明确要求维护以下文件：
   - `progress.md`：执行进度（已完成/进行中/待开始）
   - `findings.md`：发现与中间产出
   - `result.md`：任务完成后的最终结果
   - `error.json`：失败时的结构化错误信息（含 type/message/context/timestamp/recoverable）
2. Extension hooks 作为兜底机制：当子智能体某轮未更新 `progress.md` 时注入提醒，结束时未产出 `result.md` 则追加一轮
3. 上级智能体通过内置 Read 工具直接读取子智能体工作目录下的文件来了解进度（无需专门的 check_agent 工具）

### 需求 4 - Plan Mode（规划模式）

**用户故事：** 作为用户，我想要智能体先制定计划再执行，以便在执行前审查和干预计划。

#### 验收标准

1. 系统应该支持规划/执行两阶段切换
2. 规划阶段应该只允许只读工具 + 技能搜索工具，产出 `plan.yaml`
3. 执行阶段应该解锁全部工具（write/edit/bash/spawn_agent 等）
4. 用户应该能通过 `/plan` 命令查看当前 plan.yaml 的步骤状态
5. plan.yaml 中的各步骤应该实时展示状态（pending/running/completed/failed），类似 Task Manager 视图

### 需求 5 - Background Task（后台任务）

**用户故事：** 作为智能体，我想要启动长时运行的子进程（如 server、编译），以便在等待进程完成的同时继续其他工作。

#### 验收标准

1. 智能体应该能通过 `start_background` 工具启动后台子进程
2. 后台进程的 stdout/stderr 应该重定向到日志文件，供智能体通过 `check_background` 工具查看
3. 用户应该能通过 `/bg` 命令列出后台任务，`/bg <id>` 查看日志
4. 后台任务不是子智能体，是长时运行的子进程

### 需求 6 - 长期记忆

**用户故事：** 作为用户，我想要智能体在会话间保持记忆，以便积累经验和记住我的偏好。

#### 验收标准

1. 记忆基于 user ID 存储，文件格式仿照 Claude Code 的 memory 系统
2. 存储结构为 `.memory/{userId}/MEMORY.md`（索引）+ 各记忆详情文件
3. 智能体通过内置 Read/Write 工具直接读写记忆文件（无需专门的 save_memory/recall_memory 工具），系统提示词中说明记忆文件的位置和格式
4. 每次会话开始时，应该通过 `<system-reminder>` 标签将 MEMORY.md 索引注入到第一个 user input 中

### 需求 7 - Skill Registry 集成

**用户故事：** 作为智能体，我想要搜索和加载技能，以便利用已有的技能库完成任务。

#### 验收标准

1. 系统应该通过 REST API 连接已有的 Skill Registry (localhost:8765)
2. 智能体应该能通过 `search_skills` 搜索技能、`get_skill_content` 获取技能详情（含技能树和子技能节点）
3. 智能体应该能通过 `load_skill` 加载技能，加载后该技能的 MCP 工具 schema 被注入当前工具集，可直接调用
4. MCP 连接使用 `@modelcontextprotocol/sdk` 官方 SDK，按 skill 维度懒初始化

### 需求 8 - TUI 交互

**用户故事：** 作为用户，我想要一个终端界面来与智能体交互，以便输入任务、查看进度和管理智能体。

#### 验收标准

1. TUI 应该复用 pi-mono 的 `@mariozechner/pi-tui` 库
2. 交互应该使用 `/command` 斜线命令形式，不使用快捷键（避免误触）
3. 支持的命令包括：`/agents`、`/agent <id>`、`/abort <id>`、`/plan`、`/bg`、`/bg <id>`、`/memory`

### 需求 9 - Langfuse 可观测性

**用户故事：** 作为开发者，我想要记录每个 LLM 请求和工具调用到 Langfuse，以便调试和分析智能体行为。

#### 验收标准

1. 每个 LLM 请求应该作为 generation 记录到 Langfuse（包含 input/output/token 用量/延迟）
2. 每个工具调用应该作为 span 记录到 Langfuse
3. 智能体层级关系应该体现为嵌套 trace：根智能体为顶层 trace，子智能体为嵌套的子 trace
4. 通过 pi-mono 的 `before_provider_request` / `message_end` 等事件钩子采集数据
5. Langfuse 配置通过环境变量注入：`LANGFUSE_SECRET_KEY`、`LANGFUSE_PUBLIC_KEY`、`LANGFUSE_BASEURL`

### 需求 10 - 项目约束

#### 验收标准

1. 全 TypeScript 实现
2. 使用 `@mariozechner/pi-coding-agent` 的 AgentSession 作为智能体运行时
3. 不删除现有代码，原型代码放在 `pi-prototype/` 目录下
4. 使用 pnpm 作为包管理器
