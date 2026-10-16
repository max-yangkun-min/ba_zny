export interface SkillSummary {
  skill_id: string
  display_name: string
  dir_name: string
  description: string
  path: string
  references: string[]
  builtin?: boolean
  local: boolean
  has_flow?: boolean
}

export interface SkillSearchResult {
  skill_id: string
  display_name: string
  dir_name: string
  description: string
  builtin?: boolean
  local: boolean
  installed: boolean
}

export { skillDisplayName } from "@blade-hq/agent-react/internal"

export interface SkillStats {
  loaded_skill_count: number
  loaded_skill_names: string[]
  remote_configured: boolean
  remote_connected: boolean
  installed_skill_count: number
}

export interface StepSpec {
  n: number
  label: string
}

export interface StageSpec {
  id: string
  name: string
  steps: StepSpec[]
}

export interface ParallelMode {
  id: string
  name: string
  prompt_hint: string
}

export interface SkillDetail extends SkillSummary {
  content: string
  stages?: StageSpec[]
  parallel_modes?: ParallelMode[]
}
