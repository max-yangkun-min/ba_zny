export interface SkillSummary {
  name: string
  dir_name: string
  description: string
  path: string
  references: string[]
  local: boolean
}

export interface SkillDetail extends SkillSummary {
  content: string
}
