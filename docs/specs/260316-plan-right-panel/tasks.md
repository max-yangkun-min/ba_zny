# 实施计划

- [ ] 1. ui-store 扩展
  - 新增 `activeRightTab` 状态（默认 `"background"`）和 `setActiveRightTab` setter
  - 修改 `pushArtifact` 在打开面板时同时设置 `activeRightTab: "preview"`
  - _需求：需求 1, 需求 4_

- [ ] 2. 新增 extract-plan-messages 工具函数
  - 创建 `web/packages/core/src/components/plan/extract-plan-messages.ts`
  - 从完整消息列表中提取最新一段规划消息（planning_enter 到 planning_exit 之间，或最后一个未关闭的规划段）
  - _需求：需求 3_

- [ ] 3. 新增 PlanSummaryCard 组件
  - 创建 `web/packages/core/src/components/plan/PlanSummaryCard.tsx`
  - 显示规划标题、状态、阶段进度、技能/步骤统计
  - 完成且 waiting_for_input 时显示"开始执行"和"修改"按钮
  - 点击卡片切到右侧"规划"tab
  - 点击"修改"展开 textarea
  - _需求：需求 2_

- [ ] 4. PlanVisualization 调整
  - 移除 ConfirmPlanContent 组件
  - 移除 PlanOverlay portal
  - PlanningLog 在 complete 时 expanded 默认为 false
  - _需求：需求 1_

- [ ] 5. MessageList 改造
  - planning_phase block 改为渲染 PlanSummaryCard
  - 实时规划（`!block.closed && isSessionActive`）时自动切 tab + 展开面板
  - 历史加载时不触发 tab 切换
  - _需求：需求 1, 需求 2, 需求 4_

- [ ] 6. RightPanel 改造
  - 删除 activity tab 和 ActivityPanel 引用
  - 新增 plan tab，tab 顺序：后台任务 / 技能 / 规划 / 预览
  - tab 状态从 useState 改为 useUiStore.activeRightTab
  - PlanTab 直接从 chat-store / session-store 读取数据，通过 getSocket().send() 构造回调
  - 规划 tab 无数据时显示空状态
  - _需求：需求 1, 需求 3, 需求 5_

- [ ] 7. 导出和类型整理
  - 更新 packages/core/src/index.ts 导出新增类型
  - _需求：全部_
