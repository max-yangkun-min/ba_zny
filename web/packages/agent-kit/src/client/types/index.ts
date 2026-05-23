import type { components, paths } from "./rest"
import type {
  ChatEndPayload,
  ChatSendPayload,
  ClientToServerEvents,
  ServerToClientEvents,
  SessionUpdatedPayload,
  SystemErrorPayload,
  SystemNotificationPayload,
  TurnProjectionPayload,
} from "./socket-events"

export type RestPaths = paths
export type RestComponents = components

export type Session =
  paths["/api/sessions/{session_id}"]["get"]["responses"]["200"]["content"]["application/json"]
export type SessionList =
  paths["/api/sessions"]["get"]["responses"]["200"]["content"]["application/json"]
export type SkillList =
  paths["/api/skills"]["get"]["responses"]["200"]["content"]["application/json"]

export type {
  ChatEndPayload,
  ChatSendPayload,
  ClientToServerEvents,
  ServerToClientEvents,
  SessionUpdatedPayload,
  SystemErrorPayload,
  SystemNotificationPayload,
  TurnProjectionPayload,
}
