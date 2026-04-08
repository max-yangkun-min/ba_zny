import { type } from "arktype"

export const SessionStatus = type(
  "'created' | 'running' | 'completed' | 'failed' | 'interrupted' | 'waiting_for_input'",
)
export type SessionStatus = typeof SessionStatus.infer

export type TemplateId =
  | "default"
  | "skill_editor_import_deliverables"
  | "skill_editor_import_document"
  | "skill_editor_extract_history"
  | "skill_editor_create_scratch"

export type SkillEditorTemplateId = Exclude<TemplateId, "default">

export type ModeId = "planning" | "executing"

export const SessionInfo = type({
  id: "string",
  intent: "string",
  status: SessionStatus,
  created_at: "string",
  updated_at: "string",
  "template_id?": "string | null",
  "plan_summary?": "string | null",
})
export type SessionInfo = Omit<typeof SessionInfo.infer, "template_id"> & {
  template_id?: TemplateId | null
}
