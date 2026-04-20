export interface SkillSummary {
  skill_id: string
  dir_name: string
  description: string
  path: string
  references: string[]
  local: boolean
}

export interface SkillSearchResult {
  skill_id: string
  dir_name: string
  description: string
  local: boolean
}

export interface SkillStats {
  loaded_skill_count: number
  loaded_skill_names: string[]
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
