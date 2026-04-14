import { type } from "arktype"

export const SessionStatus = type(
  "'created' | 'running' | 'completed' | 'failed' | 'interrupted' | 'waiting_for_input'",
)
export type SessionStatus = typeof SessionStatus.infer

export type TemplateId =
  | "default"
  | "skill_editor"
  | "vibe_coding"

export type SkillEditorTemplateId = "skill_editor"

export type ModeId = "planning" | "executing"

export const SessionInfo = type({
  id: "string",
  intent: "string",
  status: SessionStatus,
  created_at: "string",
  updated_at: "string",
  "shared?": "boolean",
  "viewer_role?": "'owner' | 'viewer'",
  "template_id?": "string | null",
  "plan_summary?": "string | null",
})
export type SessionInfo = Omit<typeof SessionInfo.infer, "template_id"> & {
  shared?: boolean
  viewer_role?: "owner" | "viewer"
  template_id?: TemplateId | null
}
