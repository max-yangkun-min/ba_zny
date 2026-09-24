// 任务进度的判定、自动展开状态与 UI 由 SDK 统一提供；内置 Web 只保留这个兼容出口，
// 避免聊天两份实现再次产生行为差异。
export {
  getPlanUpdateDisplayState,
  isPlanUpdateTool,
  PLAN_AUTO_COLLAPSE_MS,
  parsePlanUpdate,
  pickCurrentPlanStep,
  PlanUpdateBlock,
} from "@blade-hq/agent-react/internal"
export type {
  PlanStepStatus,
  PlanUpdateData,
  PlanUpdateDisplayState,
} from "@blade-hq/agent-react/internal"
