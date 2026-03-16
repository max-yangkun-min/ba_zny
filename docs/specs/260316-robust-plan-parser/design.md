# 技术设计

## 架构概览

修改涉及三个文件：
- `core/src/blade_agent/core/executor/tasks.py` — Python 解析器
- `core/src/blade_agent/core/executor/tools.py` — Write tool 反馈注入
- `web/packages/core/src/components/plan/parse-plan-tree.ts` — TypeScript 解析器

## 详细设计

### 1. 正则表达式调整

**当前**: `^(\d+(?:\.\d+)*)\.\s+(.+)$`
**改为**: `^(\d+(?:\.\d+)*)\.?\s+(.+)$`（末尾点可选）

同时在匹配前 strip 行的前导空白。

### 2. `_first_numbered_segment` / `firstNumberedSegment` 逻辑调整

**当前行为**: 遇到 `## 标题` 或 `---` 就停止扫描
**改为**: 跳过非编号行（标题、分隔线、段落文本等），继续扫描后续编号行

保留"编号重置检测"逻辑：当已有较大编号后又遇到新的 `1.` 时停止（避免解析验证清单等不相关列表）。

### 3. Write tool PLAN.md 反馈

在 `tools.py` 的 `restricted_write_impl`（规划模式的 Write 实现）中，当写入 PLAN.md 时：
1. 调用 `TaskTracker.load_from_plan_markdown()` 解析内容
2. 将解析结果格式化为反馈文本追加到返回值

反馈格式：
```
已写入 N 字符到 /path/to/PLAN.md

解析结果: 共识别 M 个任务步骤
- task-1: 步骤描述 [[技能]]
- task-2: 子步骤描述 (depends_on: task-1)
...
```

如果解析出 0 个任务：
```
已写入 N 字符到 /path/to/PLAN.md

⚠ 未能从 PLAN.md 中解析出任何任务步骤。请检查格式：
- 使用层级编号: 1. / 1.1. / 1.1.1.
- 用 [[技能名称]] 引用技能
- 确保编号行之间不被 Markdown 标题或分隔线打断
```

### 4. 前后端一致性

TypeScript `parse-plan-tree.ts` 的 `NUMBERED_LINE_RE` 和 `firstNumberedSegment` 做相同修改。

## 测试策略

- 为 Python 解析器新增测试用例覆盖：无末尾点、带前导空白、标题穿插、混合格式
- 现有 14 个测试必须继续通过（向后兼容）
- 使用 tmp.md 作为集成测试样本
