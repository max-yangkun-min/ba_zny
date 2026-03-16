# 实施计划

- [ ] 1. 新增 `task-hierarchy.ts` 纯函数模块
  - 实现 `computeHierarchy(tasks)` 函数：DAG 防御（自依赖、环、缺失父节点、重复依赖）+ 层级编号计算 + 任务分组
  - 导出 `TaskGroup` 类型
  - _需求：需求 2, 需求 3_

- [ ] 2. 重构 `TaskPanel.tsx`
  - 调用 `computeHierarchy` 获取分组和编号
  - 折叠态：默认 collapsed=true，显示进度条 + 完成数 + 当前任务 + 下一个未阻塞任务
  - 展开态：按 TaskGroup 渲染，max-h-48 overflow-y-auto
  - 自动折叠逻辑：useEffect 监听 groupStatus 变化清除 manualOverrides
  - _需求：需求 1, 需求 3, 需求 4_

- [ ] 3. 重构 `TaskItem.tsx`
  - 去掉 depth/blockedBy/critical props
  - 增加 number prop 显示层级编号
  - 根任务行支持点击折叠/展开
  - _需求：需求 2, 需求 3_

- [ ] 4. 验证
  - lint + typecheck 通过
  - 手动验收折叠/展开交互
