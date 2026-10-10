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
  /** 主体是固定流程(flows/main.yaml)。旧后端不返回时为 undefined。 */
  has_flow?: boolean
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

// 展示名规则只有一份（agent-react），输入框的技能菜单与内置 Web 页面共用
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
