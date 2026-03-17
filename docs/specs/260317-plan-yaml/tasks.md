# 实施计划

- [ ] 1. 后端核心：YAML 解析与校验 (`tasks.py`)
  - 删除旧的 Markdown 解析逻辑（3 个正则、3 个函数）
  - 新增 `validate_plan_yaml(data)` 校验函数
  - 新增 `load_from_plan_yaml(yaml_str)` 解析函数
  - _需求：需求 3_

- [ ] 2. 后端工具层：提示词、写入校验、工具更新 (`tools.py`)
  - 更新 `PLANNING_MODE_CONSTRAINT` 提示词（YAML 格式 + 示例）
  - `PLANNING_WRITE_ALLOWLIST` 改为 `{"plan.yaml"}`
  - `restricted_write_impl` 中添加校验逻辑（失败拒绝写入）
  - `_format_plan_parse_feedback` 改用 YAML 解析
  - `exit_plan_mode_impl` 读取 `plan.yaml`
  - `make_sync_plan_tool` 更新默认路径、错误文案、解析调用
  - _需求：需求 2, 需求 5_

- [ ] 3. 后端引擎层 (`engine.py`)
  - `exit_planning_mode` 中 `PLAN.md` → `plan.yaml`
  - `load_from_plan_markdown` → `load_from_plan_yaml`
  - planning summary 改为结构化摘要
  - _需求：需求 5_

- [ ] 4. 后端其他引用更新
  - `fork.py` 第 244-245 行：`PLAN.md` → `plan.yaml`
  - `tui/commands.py`：更新文案
  - `tui/app.py`：更新文案
  - _需求：需求 5_

- [ ] 5. 前端：YAML 解析替换 (`parse-plan-tree.ts`)
  - 添加 `js-yaml` + `@types/js-yaml` 依赖
  - 删除旧的 Markdown 正则和函数
  - 重写 `parsePlanTree` 为 YAML 解析
  - _需求：需求 4_

- [ ] 6. 前端：消息提取和 mock 更新
  - `parse-plan-messages.ts`：匹配 `plan.yaml`
  - `plan-mock.ts`：更新 mock 数据
  - _需求：需求 4_

- [ ] 7. 测试更新
  - `tests/test_tasks.py`：重写为 YAML 测试 + 校验边界测试
  - `tests/test_planning_mode.py`：更新为 `plan.yaml` + 校验失败测试
  - `tests/test_sync_plan.py`：更新为 YAML 格式
  - _需求：需求 1-5_

- [ ] 8. 清理
  - 删除 `docs/specs/260316-robust-plan-parser/` 目录
  - _需求：无_
