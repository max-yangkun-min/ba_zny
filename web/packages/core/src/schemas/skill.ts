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
  remote_skill_count: number
}

export interface SkillDetail extends SkillSummary {
  content: string
}
