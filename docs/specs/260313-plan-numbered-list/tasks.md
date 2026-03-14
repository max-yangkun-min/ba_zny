# 实施计划

- [ ] 1. 更新后端解析器 `tasks.py`
  - `load_from_plan_markdown()` 已重写为编号列表解析（已完成）
  - 确认移除了所有旧格式解析代码
  - _需求：需求 2_

- [ ] 2. 更新 LLM 提示词 `tools.py`
  - `PLANNING_MODE_CONSTRAINT` 阶段 2 格式说明已更新（已完成）
  - 确认包含编号示例、`[[技能名]]` 语法、叶子节点规则
  - _需求：需求 4_

- [ ] 3. 更新前端解析器 `parse-plan-tree.ts`
  - `parsePlanTree()` 已重写为编号列表解析（已完成）
  - 确认 `PlanNode` 类型无需修改
  - _需求：需求 3_

- [ ] 4. 更新 mock 数据 `plan-mock.ts`
  - 将 mock 中的 checklist 格式改为编号列表（已完成）
  - _需求：需求 5_

- [ ] 5. 更新测试用例 `test_tasks.py`
  - 将所有 plan_md 字符串改为编号列表格式
  - 保持断言逻辑不变
  - _需求：需求 5_

- [ ] 6. 更新测试用例 `test_sync_plan.py`
  - 将所有 plan_md 字符串改为编号列表格式
  - 保持断言逻辑不变
  - _需求：需求 5_

- [ ] 7. 运行测试和 lint 验证
  - `uv run pytest`
  - `cd web && pnpm typecheck`
  - `uv run ruff check core/src/ tests/`
