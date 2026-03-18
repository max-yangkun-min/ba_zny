# 实施计划

- [x] 1. 修改 `agent-manager.ts`：引入 sessionDir，重构路径逻辑
  - 新增 `sessionDir` 属性
  - userId 默认值改为 `"default_user"`
  - `#memoryDir()` 改为 `.blade/memory/{userId}`
  - `#prepareRootWorkspace()` 创建 sessionDir + `.blade/memory/`
  - root agent workDir 改为 sessionDir
  - child/background 路径基准改为 sessionDir
  - `#prepareChildWorkspace()` 增加 `task_plan.md`
  - _需求：需求 1, 需求 2_

- [x] 2. 修改 `prompts.ts`：子智能体 prompt 增加 task_plan.md 说明
  - _需求：需求 2_

- [x] 3. 修改 `index.ts`：适配 sessionDir + 新 memory 路径
  - plan-mode 传入 sessionDir
  - renderMemory 路径修正
  - _需求：需求 1_

- [x] 4. 修改 `plan-mode.ts`：无代码改动（语义由调用方保证）
  - _需求：需求 1_

- [x] 5. 新建 `pi-prototype/.gitignore`
  - _需求：需求 3_

- [x] 6. 重构 `plan-mode.ts`：plan.yaml 支持嵌套结构
  - write_plan 改为接收 yaml_content 字符串参数
  - PlanStep 增加 description 和递归 steps 字段
  - 新增 PlanData 接口（title + description + steps）
  - PlanTracker 改为基于 PlanData
  - 去掉 TypeBox 结构化 schema，改为运行时手动校验
  - 校验：顶层 title 必填、steps 非空、id 唯一、depends_on 引用有效、递归子步骤
  - renderPlanSummary 支持嵌套缩进渲染
  - _需求：需求 5_
