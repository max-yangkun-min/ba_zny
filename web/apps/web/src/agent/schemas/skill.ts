export interface SkillSummary {
  skill_id: string
  display_name: string
  dir_name: string
  description: string
  path: string
  references: string[]
  /** Platform-provided skill; hidden outside developer view. */
  builtin?: boolean
  local: boolean
}

export interface SkillSearchResult {
  skill_id: string
  display_name: string
  dir_name: string
  description: string
  /** Platform-provided skill; hidden outside developer view. */
  builtin?: boolean
  local: boolean
  /** 本地技能恒为 true；Hub 结果为该账号是否已安装。 */
  installed: boolean
}

type SkillDisplayTarget = {
  skill_id?: string | null
  display_name?: string | null
  skillId?: string | null
  displayName?: string | null
}

export function skillDisplayName(skill: SkillDisplayTarget): string {
  const displayName = (skill.display_name ?? skill.displayName ?? "").trim()
  if (displayName) {
    return displayName
  }
  return (skill.skill_id ?? skill.skillId ?? "").trim()
}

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
