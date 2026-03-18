# 实施计划

- [ ] 1. 项目骨架
  - package.json（依赖：@mariozechner/pi-coding-agent, @modelcontextprotocol/sdk, langfuse, yaml）
  - tsconfig.json
  - .env 模板（LLM + Langfuse 配置）
  - 入口文件 src/index.ts
  - _需求：需求 10_

- [ ] 2. Skill Registry REST 客户端
  - src/skill-client.ts：search、getContent、list
  - 连接 localhost:8765
  - _需求：需求 7_

- [ ] 3. 技能树构建
  - src/skill-tree.ts：extractRefs、buildSkillTree
  - 移植 Python build_skill_tree() 逻辑
  - _需求：需求 7_

- [ ] 4. MCP 客户端
  - src/mcp-client.ts：McpClientPool（带并发保护）
  - 基于 @modelcontextprotocol/sdk
  - listTools、callTool、closeAll
  - _需求：需求 7_

- [x] 5. Langfuse Extension
  - src/langfuse.ts：createLangfuseExtension
  - LLM generation + tool span + 智能体嵌套 trace
  - 降级处理（无 usage 数据时不报错）
  - _需求：需求 9_

- [x] 6. 自定义工具
  - src/custom-tools.ts
  - spawn_agent（含超时 + AbortSignal）
  - search_skills、get_skill_content、load_skill
  - start_background、check_background
  - _需求：需求 2, 5, 7_

- [x] 7. 系统提示词
  - src/prompts.ts
  - 根智能体提示词（含记忆文件位置说明）
  - 子智能体 Planning with Files 提示词
  - _需求：需求 3, 6_

- [x] 8. Agent Manager
  - src/agent-manager.ts
  - createRootAgent、createChildAgent（同步/异步）
  - 唯一 ID 生成（{index}_{skill简称}_{随机hex}）
  - 注入 Langfuse extension + 子智能体 hooks
  - _需求：需求 2, 3_

- [ ] 9. Plan Mode Extension
  - src/plan-mode.ts
  - 规划/执行两阶段切换
  - plan.yaml 格式定义
  - PlanTracker（步骤状态追踪）
  - _需求：需求 4_

- [ ] 10. TUI 入口 + 斜线命令
  - src/index.ts：pi-mono interactive mode 集成
  - /agents、/agent、/abort、/plan、/bg、/memory 命令
  - _需求：需求 8_

- [ ] 11. 端到端验证
  - 用简单任务跑通 spawn_agent → Read progress.md → result.md 流程
  - 验证 Langfuse trace 是否正确上报
  - _需求：需求 1, 2, 9_
