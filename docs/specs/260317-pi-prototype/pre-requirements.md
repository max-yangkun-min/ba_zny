# Pi Prototype 需求文档

## 1. 目标

构建一个多智能体编排原型，验证"技能树驱动 + 文件协作"的多智能体架构。

**验收 prompt**：

> 使用通用作战筹划，请根据通用三阶段五步骤作战筹划流程，规划攻占岛屿的作战计划。按照五个阶段（态势获取与分析、方案拟制、推演评估与决心、计划制定、执行监控）依次完成完整筹划，输出各阶段报告和最终作战计划。

**效果要求**：

- 用户能看到 plan.yaml 中的各步骤正在逐步执行或已完成（类似 Task Manager 视图）
- 各阶段报告独立产出，最终汇总为完整作战计划

## 2. 硬性限制

### 2.1 技术栈

- **全 TypeScript 实现**，使用 `@mariozechner/pi-coding-agent` 的 AgentSession 作为智能体运行时
- **LLM**：MiniMax 2.5
- **Skill Registry**：已有的 Python 服务 (localhost:8010)，通过 REST API + MCP StreamableHTTP 端点调用，保持不变

### 2.2 多智能体能力

- **spawn_agent 支持同步/异步两种模式**：由智能体在调用时决定 blocking 或非 blocking
- **可递归 spawn**：子智能体可以继续 spawn 孙智能体（多层嵌套）
- **错误结构化落盘**：执行失败时错误信息写入结构化文件（如 error.json），上级智能体读取后自行决定重试、跳过或升级处理
- 不是每个 skill 都要 spawn 子智能体，由智能体自行判断任务复杂度

### 2.3 核心功能

- **Plan Mode（规划模式）**：智能体先制定计划（plan.yaml），再按计划执行。用户可查看和干预计划
- **Background Task（后台任务）**：支持将任务放到后台执行，不阻塞用户交互
- **长期记忆**：智能体在会话间保持记忆，积累经验

### 2.4 项目约束

- **不删除现有代码**，原型代码放在 `pi-prototype/` 目录下
- **代码位置**：`houston/pi-prototype/`

## 3. 参考资料

- pi-mono SDK：`~/github/pi-mono/packages/coding-agent/`
- pi-mono plan-mode 扩展：`~/github/pi-mono/packages/coding-agent/examples/extensions/plan-mode/`
- 已有技能树构建逻辑：`houston/core/src/blade_agent/core/skill_registry.py`
- pi-agent-demo 技能树移植：`~/playground/pi-agent-demo/`
