import { type } from "arktype"

export const SessionStatus = type(
  "'created' | 'running' | 'completed' | 'failed' | 'interrupted' | 'waiting_for_input'",
)
export type SessionStatus = typeof SessionStatus.infer

export const SessionInfo = type({
  id: "string",
  intent: "string",
  status: SessionStatus,
  created_at: "string",
  updated_at: "string",
  "entry_type?": "string | null",
  "plan_summary?": "string | null",
})
export type SessionInfo = typeof SessionInfo.infer
