# Findings & Decisions

## Requirements
- 读取 `docs/specs/260317-plan-yaml/` 下需求、设计、任务文档并按任务顺序实现
- `tasks.py` 删除旧 Markdown 解析，新增 `validate_plan_yaml` 与 `load_from_plan_yaml`
- `tools.py` 更新提示词、allowlist、受限写入校验、反馈函数、退出规划模式、同步工具
- `engine.py` 将 `PLAN.md` 切换为 `plan.yaml`，更新解析与 summary 生成
- `fork.py`、TUI、前端 plan 解析、fixtures、测试全部切换到 YAML
- `restricted_write_impl` 必须拒绝：非法 YAML、缺少 `title/objective/steps`、空 `steps`、非叶子缺少 `skill`、strip 后为空字符串
- `children: []` 视为叶子节点；未知字段忽略不报错
- 删除 `docs/specs/260316-robust-plan-parser/`

## Research Findings
- `tasks.py` 现有实现完全依赖 numbered markdown 正则提取，包含 `_NUMBERED_LINE_RE`、`_HEADING_PREFIX_RE`、`_FENCED_BLOCK_RE` 及 `load_from_plan_markdown`
- `tools.py` 规划模式限制、写入反馈、`ExitPlanMode`、`sync_plan_task` 均硬编码 `PLAN.md`
- `engine.py` 的 `exit_planning_mode()` 直接读取 `PLAN.md` 原文并拼接到 `<planning-summary>`
- `fork.py` 会把 `PLAN.md` 原文注入子智能体上下文
- TUI 文案也直接暴露 `PLAN.md`
- 前端 `parse-plan-tree.ts` 用 markdown 正则解析树，`parse-plan-messages.ts` 只匹配写入 `PLAN.md`
- 测试大多围绕 markdown 解析，需要整体替换为 YAML 数据并补新校验边界
- Python 侧校验和加载已统一到 `validate_plan_yaml()` / `load_from_plan_yaml()`
- 前端 `parsePlanTree()` 已改为 `js-yaml`，用 `title` 作为根节点、`objective` 合并进 notes 展示
- 针对 `restricted_write_impl` 已覆盖合法写入、结构校验失败、YAML 语法失败和路径逃逸四类测试

## Technical Decisions
| Decision | Rationale |
|----------|-----------|
| 先替换后端数据模型和文件名，再处理前端解析与测试 | 先稳定数据源，再统一消费端 |
| `plan.yaml` 的树形依赖继续沿用现有任务模型 | 减少 `TaskTracker` 其余逻辑改动，只替换输入解析层 |
| `sync_plan_task` 继续以整棵 steps 树的所有节点作为任务集合 | 与 `TaskTracker` 的任务视图保持一致，避免同步语义分叉 |

## Issues Encountered
| Issue | Resolution |
|-------|------------|
|       |            |

## Resources
- `docs/specs/260317-plan-yaml/requirements.md`
- `docs/specs/260317-plan-yaml/design.md`
- `docs/specs/260317-plan-yaml/tasks.md`

## Visual/Browser Findings
- 无
