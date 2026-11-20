import type { PlanAgentRef, PlanDocument, PlanLeafStatus, PlanNode } from "@blade-hq/agent-client"

export function hasRealBranching(nodes: PlanNode[]): boolean {
  const outgoing = new Map<string, number>()
  let roots = 0
  for (const node of nodes) {
    const dependencies = new Set(node.depends_on)
    if (dependencies.size > 1) return true
    if (dependencies.size === 0 && ++roots > 1) return true
    for (const dependency of dependencies) {
      const count = (outgoing.get(dependency) ?? 0) + 1
      if (count > 1) return true
      outgoing.set(dependency, count)
    }
  }
  return false
}

export function selectPlanPresentation(plan: PlanDocument): "compact-bar" | "graph" {
  if (plan.phase === "draft" || plan.nodes.length > 4 ||
      plan.nodes.some((node) => node.parent_id || node.agent_ref) || hasRealBranching(plan.nodes)) return "graph"
  return "compact-bar"
}

export function isTerminalPlanStatus(status?: PlanLeafStatus): boolean {
  return status === "done" || status === "skipped" || status === "failed"
}

export function deriveParentStatus(children: PlanNode[]): PlanLeafStatus {
  if (children.some((node) => node.status === "running")) return "running"
  if (children.some((node) => node.status === "failed")) return "failed"
  if (children.every((node) => node.status === "skipped")) return "skipped"
  if (children.every((node) => isTerminalPlanStatus(node.status))) return "done"
  return "pending"
}

export const planStatusLabels: Record<PlanLeafStatus, string> = {
  pending: "待开始",
  running: "进行中",
  done: "已完成",
  failed: "未成功",
  skipped: "已跳过",
}

export interface PlanAgentExecution {
  child_session_id: string
  agent: string
  execution_id: string
  request_id?: string
  status: string
}

export interface PlanAgentActions {
  findExecution?: (ref: PlanAgentRef) => PlanAgentExecution | undefined
  openExecution?: (execution: PlanAgentExecution) => void
}

export function matchingPlanExecution(ref: PlanAgentRef, execution?: PlanAgentExecution): PlanAgentExecution | undefined {
  if (!ref.execution_id || !execution?.child_session_id || execution.agent !== ref.agent ||
      execution.execution_id !== ref.execution_id ||
      (ref.request_id && execution.request_id !== ref.request_id)) return undefined
  return execution
}
