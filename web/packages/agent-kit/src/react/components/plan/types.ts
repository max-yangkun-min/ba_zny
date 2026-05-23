export interface SkillInfo {
  skillId: string
  displayName?: string
  description: string
  content?: string
  references?: string[] // [[skill_id]] links found in content
}

export interface SkillCatalogItem {
  skillId: string
  displayName?: string
}

export interface PlanNode {
  id: string
  label: string
  skillRef: string | null // skill_id or null for generic tasks
  children: PlanNode[]
  depth: number
  status: "pending" | "running" | "done" | "failed"
}

export type Phase = "discovering" | "analyzing" | "generating"

export interface PlanData {
  intent: string
  /** All skills returned by search_skills (candidates) */
  searchResults: SkillInfo[]
  /** Skills selected via get_skill_content (subset of searchResults, with content populated) */
  selectedSkills: SkillInfo[]
  plan: { root: PlanNode; notes: string[] } | null
  /** Raw plan YAML content (non-empty even if parsePlanTree yields no plan) */
  hasPlanContent: boolean
  /** PLAN.yaml exists but failed to parse/validate for UI rendering */
  parseError: string | null
  /** AskUserQuestion tool calls found in planning messages */
  askQuestions: Array<{
    toolCallId: string
    data: {
      questions: Array<{
        question: string
        options: Array<{ label: string; description: string }>
        multiSelect?: boolean
      }>
    }
  }>
  /** File paths from Read tool calls (with status) */
  readFiles: Array<{
    path: string
    status: "pending" | "done" | "error" | "cancelled" | "awaiting_answer"
  }>
  /** The last pause-triggering tool in this phase: determines what UI to show */
  lastPauseTool: "AskUserQuestion" | "ExitPlanMode" | null
}
