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
  remote_configured: boolean
  remote_connected: boolean
  installed_skill_count: number
}

export interface SkillDetail extends SkillSummary {
  content: string
}
