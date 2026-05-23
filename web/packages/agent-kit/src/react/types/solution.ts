export enum LayoutType {
  Default = "default",
  SkillEditor = "skill-editor",
  BladeCoa = "blade-coa",
}

export interface Solution {
  id: string
  name: string
  version: string
  description?: string | null
  layout_type: LayoutType | string
  initial_mode?: "planning" | "executing" | string | null
  initial_message?: string | null
  roles?: BizRole[] | null
  data?: Record<string, unknown> | null
}

export interface BizRole {
  id: string
  name: string
  description?: string | null
}
