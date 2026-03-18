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
