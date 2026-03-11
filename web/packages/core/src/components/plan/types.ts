export interface SkillInfo {
  name: string
  description: string
  content?: string
  references?: string[] // [[skill_name]] links found in content
}

export interface PlanNode {
  id: string
  label: string
  skillRef: string | null // skill name or null for generic tasks
  children: PlanNode[]
  depth: number
}

export type Phase = "idle" | "discovering" | "analyzing" | "generating" | "complete"

export interface PlanVariant {
  name: string
  root: PlanNode
  notes: string[]
}

export interface PlanData {
  intent: string
  /** All skills returned by search_skills (candidates) */
  searchResults: SkillInfo[]
  /** Skills selected via get_skill_content (subset of searchResults, with content populated) */
  selectedSkills: SkillInfo[]
  variants: PlanVariant[]
}
