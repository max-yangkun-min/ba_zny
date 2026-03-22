# 实施计划

- [ ] 1. SkillMeta 扩展 + SkillRegistry 搜索优化
  - SkillMeta 新增 `type: SkillType` 和 `context: str | None` 字段
  - `_extract_skill_meta_from_content()` 解析 frontmatter 中的 context 字段
  - `search()` 方法：远程结果携带 type/context 字段，按类型分组返回（Command×2 + Skill×10）
  - 移除本地技能全量塞入逻辑，本地技能也参与搜索排序
  - _需求：需求 3, 需求 6_

- [ ] 2. 工具重命名 PascalCase
  - `search_skills` → `SearchSkills`
  - `get_skill_content` → `GetSkillContent`
  - `list_skill_tools` → `ListSkillTools`
  - `run_skill_tool` → `RunSkillTool`
  - 同步更新 system prompt、日志、描述中的交叉引用
  - _需求：需求 4_

- [ ] 3. fork.py 简化——移除递归 fork
  - 移除 `MAX_FORK_DEPTH`、`depth` 参数、深度检查
  - 移除子智能体的 `child_fork_def` / `child_fork_impl` 创建和注入
  - 移除 `current_skill_dir` 参数及自 fork 检查
  - 子智能体工具集：mcp_tool_defs + skill_tool_defs + builtin_defs（无 Agent，无 AskUserQuestion）
  - _需求：需求 2_

- [ ] 4. EXECUTOR_SYSTEM_PROMPT 增加分流推荐
  - 新增"技能执行策略"段落，说明 context:fork 推荐标记
  - SearchSkills 返回结果 JSON 新增 type 和 context 字段
  - _需求：需求 1_

- [ ] 5. PLANNING_MODE_CONSTRAINT 双方案 + ExitPlanMode 改造
  - 阶段 2 工作流改为产出两个方案（技能驱动 + 自主规划）
  - PLAN.yaml 双方案格式：顶层 `plans` 列表
  - ExitPlanMode 返回两个方案供选择
  - `validate_plan_yaml` 适配双方案格式
  - _需求：需求 5_

- [ ] 6. 测试验证
  - 单元测试：SkillMeta 新字段、search 分组、context 解析
  - 端到端测试：使用 OpenRouter API key 测试完整流程
  - 回归：确保现有功能不被破坏
