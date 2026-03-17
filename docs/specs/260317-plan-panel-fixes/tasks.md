# 实施计划

- [ ] 1. 修复 PlanVisualization 高度问题
  - 最外层 div 添加 `h-full`
  - Phase 内容区域 `min-h-[360px]` → `flex-1 min-h-0`
  - Phase 3 容器与 Phase 1/2 统一使用 `absolute inset-0 overflow-y-auto`
  - _需求：需求 1_

- [ ] 2. 去除动画时间线，直接渲染最终状态
  - 删除 `use-phase-timeline.ts`
  - PlanVisualization 中去掉 `usePhaseTimeline` 调用，用 `useState<number>` 管理当前查看的 tab
  - 根据数据可用性自动计算最新阶段 index（有 variants → 2，有 selectedSkills → 1，有 searchResults → 0）
  - 去掉"跳过动画"按钮和 `autoPlay` prop
  - 处理 `hasPlanContent && variants.length === 0` 边界情况：Phase 3 显示占位提示
  - PlanningLog 的 `defaultExpanded` 改为根据 sessionStatus 判断
  - _需求：需求 2_

- [ ] 3. 简化子组件 props
  - SkillDiscovery：去掉 `discoverStep`、`visibleSearchResults`、`visibleSelections`，始终显示完整搜索结果和选中技能
  - SkillAnalysis：去掉 `expandedCount`，始终全部展开
  - PlanTree：去掉 `visibleDepth`，始终显示全部深度；去掉淡入动画
  - _需求：需求 2_

- [ ] 4. 更新 PlanDevPage
  - 去掉 `autoPlay` 切换按钮
  - 保留导出日志按钮
  - PlanVisualization 不再传 `autoPlay` prop
  - _需求：需求 2_

- [ ] 5. 修复远程技能树构建
  - `build_skill_tree` 去除 `allow_remote` 参数，始终允许远程解析
  - 新增 `_extract_namespace` 方法提取命名空间前缀
  - `_resolve_body` 修改：接收 `namespace` 参数，namespace 优先解析
  - `_build_tree_recursive` 传递 `namespace`
  - `get_skill_content_impl` 调用简化（去掉 allow_remote）
  - _需求：需求 3_

- [ ] 6. 更新测试
  - 去掉 `allow_remote` 相关测试用例
  - 新增 namespace 前缀解析测试（裸名引用 + namespace 前缀自动拼接）
  - 新增远程解析回退测试
  - _需求：需求 3_

- [ ] 7. 前端 Lint + TypeScript 检查
  - `cd web && pnpm lint`
  - `cd web && pnpm typecheck`
  - _需求：全部_
