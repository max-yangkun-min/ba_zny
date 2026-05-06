export enum LayoutType {
  Default = "default",
  SkillEditor = "skill-editor",
}

export interface Solution {
  id: string
  name: string
  version: string
  description?: string | null
  layout_type: LayoutType | string
  initial_mode?: "planning" | "executing" | string | null
  initial_message?: string | null
}
