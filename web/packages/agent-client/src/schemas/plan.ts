export type PlanLeafStatus = "pending" | "running" | "done" | "failed" | "skipped"
export type PlanPhase = "draft" | "executing" | "completed"

export interface PlanAgentRef {
  agent: string
  execution_id?: string
  request_id?: string
}

export interface PlanNode {
  id: string
  label: string
  parent_id?: string
  depends_on?: string[]
  agent_ref?: PlanAgentRef
  status?: PlanLeafStatus
  note?: string
}

export interface PlanDocument {
  plan_id: string
  title: string
  phase: PlanPhase
  nodes: PlanNode[]
  revision: number
}

export interface ApprovePlanInput {
  plan_id: string
  revision: number
  expected_branch_tip: string
}

export function readPlanDocument(value: unknown): PlanDocument | null {
  const plan = value as Partial<PlanDocument> | null | undefined
  if (!plan || typeof plan.plan_id !== "string" || typeof plan.title !== "string" ||
      typeof plan.revision !== "number" || !Array.isArray(plan.nodes) ||
      (plan.phase !== "draft" && plan.phase !== "executing" && plan.phase !== "completed")) return null
  return plan as PlanDocument
}
