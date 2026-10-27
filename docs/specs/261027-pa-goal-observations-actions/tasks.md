# 实施与验证

对应 #4016，Related to #3952。

- [x] 观察直接发布：来源与核查时间、现状摘要、lazy 工具和 proactive 提示、时间线展示。
- [x] 行动闭环：内部附件 actionId 与 hint、显式委派/追加、按 generation 保存结果、业务结论及拒绝查询、重置清理、展示去重。
- [x] 94 项相关回归通过：`pnpm --dir web --filter @agent/personal-agent exec tsx --test tests/goal-actions.test.ts tests/proactive.test.ts tests/display.test.ts tests/workflow.test.ts tests/configuration.test.ts tests/connector-cards.test.ts`。包含真实 reconcile 逻辑的模拟 SDK 回执，未调用真实模型。
- [x] `pnpm --dir web --filter @agent/personal-agent build`：类型检查、Vite 与服务构建通过。
- [x] `pnpm --dir web lint`：1462 文件检查通过，有 11 条既有 warning。PA 位于 web 外，单独对 PA 文件运行 Biome 会报告既有规则错误，本次未扩大清理；新增回归文件单独 lint 通过。
- [x] Chrome 使用本地生产构建、真实 PA RPC/SQLite 与明确标注的示例数据：目标列表、观察来源展开、行动处理中/已完成/执行结束待确认、文件预览正常；保持页面打开后由后端更新结果，实时变更可见。
- [x] `git diff --check`；work-display Skill 按真实行号格式约 2597 字符，低于读取阈值。

浏览器截图：本机 `~/artifacts/pa-goals-observation-action.png`。本地验收服务与脚本已清理，不提交临时入口或模拟登录路径。

## 未验证与限制

未做生产账号或真实模型端到端验收，未部署，未测窄屏，未跑无关全量回归。模型仍需显式传 actionId 并提交最终业务结论；遗漏时保持未处理/待确认，不猜测关联或成功。语义重复由提示与查询既有记录约束，同一工具动作重试由持久化回执幂等保证。

无新环境变量、语义去重服务或旧数据回填；新增两张 SQLite 表，只增不改旧事件。已有目标暂停/归档仍能接收已关联任务结果。新增回归覆盖跨用户/错误目标引用、重复投递、重启、失败/停止、缺少 submit_result、多任务提前结论、旧代结果与无关后续执行。Review 发现混合行动/新进展可能被整条跳过，已改为仅跳过引用完全覆盖的重复项；新任务或新消息等混合引用明确报错供拆分重提，补充回归并重跑 94 项及构建通过。
