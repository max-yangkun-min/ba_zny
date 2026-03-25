export interface SkillSummary {
  name: string
  dir_name: string
  description: string
  path: string
  references: string[]
  local: boolean
}

export interface SkillStats {
  loaded_skill_count: number
  remote_connected: boolean
  remote_skill_count: number
}

export interface SkillDetail extends SkillSummary {
  content: string
}
