import type { SessionInfo, SessionsResource } from "@blade-hq/agent-client"
import { apiFetch, getClient } from "./client"
export type {
  CreateSessionRequest,
  GlobalSearchConversationResult,
  GlobalSearchFileResult,
  GlobalSearchResult,
  GlobalSearchResultItem,
  FileEntry,
  ImportSessionOptions,
  PaginatedSessionsResult,
  SessionContextStats,
  SessionTurnsPage,
  SessionHistory,
  SessionsResource,
  ShareLinkResult,
  UploadFileEntry,
  UploadFilesOptions,
} from "@blade-hq/agent-client/internal"

// 以下类型未从 @blade-hq/agent-client 公共面导出，在此按新包 SessionsResource 的
// 接口定义本地保留一份，供 apps/web 内部消费。
export interface CheckpointNode {
  id: string
  parent_id: string | null
  content_preview: string
  content: string
  timestamp: string
}

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: string } }

export interface HistoryNode {
  id: string
  parent_id: string | null
  kind: string
  role: string
  timestamp: string
  preview: string
  content: string | ContentPart[]
  tool_calls: Array<{
    id?: string
    type?: string
    function?: { name?: string; arguments?: string }
  }> | null
  usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null
  total_tokens: number
  token_diff: number
  is_deprecated: boolean
  loop_name: string
}

export interface TokenizeResult {
  model: string
  prompt_tokens: number
  prompt: string
}

export interface SkillDevSession {
  session: SessionInfo
  skill_id: string
  display_name: string
  skill_description: string
}

export interface ImportPreviewSkill {
  name: string
  description: string
  path: string
}

/** Legacy archive decode shape only; custom scenario scripts are never executed. */
export interface ImportPreviewScenario {
  scenario?: { name?: string }
  skills?: string[]
  preview_urls?: string[]
  init_script?: string
  generated_at?: string
}

export interface ImportPreview {
  user_messages: string[]
  turn_count: number
  skills: ImportPreviewSkill[]
  /** Retained for older responses. Current servers always return null. */
  scenario: ImportPreviewScenario | null
}

export interface SessionExtraInfo {
  session_id?: string | null
  extra?: Record<string, unknown> | null
  created_at?: string
  updated_at?: string
}

const r = (): SessionsResource => getClient().sessions

export const listSessions = (...args: Parameters<SessionsResource["listSessions"]>) => r().listSessions(...args)
export const listSessionsPaginated = (...args: Parameters<SessionsResource["listSessionsPaginated"]>) => r().listSessionsPaginated(...args)
export const listSessionsWithSkillData = (
  ...args: Parameters<SessionsResource["listSessionsWithSkillData"]>
): Promise<SkillDevSession[]> => r().listSessionsWithSkillData(...args)
export const searchOwnedContent = (
  ...args: Parameters<SessionsResource["searchOwnedContent"]>
): ReturnType<SessionsResource["searchOwnedContent"]> => r().searchOwnedContent(...args)
export const createSession = (...args: Parameters<SessionsResource["createSession"]>) => r().createSession(...args)
export const createSessionWithRequest = (...args: Parameters<SessionsResource["createSessionWithRequest"]>) => r().createSessionWithRequest(...args)
export const getSession = (...args: Parameters<SessionsResource["getSession"]>) => r().getSession(...args)
export const updateSession = (...args: Parameters<SessionsResource["updateSession"]>) => r().updateSession(...args)
export const pinSession = (...args: Parameters<SessionsResource["pinSession"]>) => r().pinSession(...args)
export const startReplaySession = (...args: Parameters<SessionsResource["startReplaySession"]>) => r().startReplaySession(...args)
export const updateReplaySession = (...args: Parameters<SessionsResource["updateReplaySession"]>) => r().updateReplaySession(...args)
export const getReplayPreview = (...args: Parameters<SessionsResource["getReplayPreview"]>) => r().getReplayPreview(...args)
export const updateSharing = (...args: Parameters<SessionsResource["updateSharing"]>) => r().updateSharing(...args)
export const updateSessionMemory = (...args: Parameters<SessionsResource["updateSessionMemory"]>) => r().updateSessionMemory(...args)
export const createShare = (...args: Parameters<SessionsResource["createShare"]>) => r().createShare(...args)
export const revokeShare = (...args: Parameters<SessionsResource["revokeShare"]>) => r().revokeShare(...args)
export const getSharedSession = (...args: Parameters<SessionsResource["getSharedSession"]>) => r().getSharedSession(...args)
export const getSessionTasks = (...args: Parameters<SessionsResource["getSessionTasks"]>) => r().getSessionTasks(...args)
export const getSessionTurns = (...args: Parameters<SessionsResource["getSessionTurns"]>) => r().getSessionTurns(...args)
export const getSessionTurnsPage = (...args: Parameters<SessionsResource["getSessionTurnsPage"]>) => r().getSessionTurnsPage(...args)
export const getSessionTurnIndex = (...args: Parameters<SessionsResource["getSessionTurnIndex"]>) => r().getSessionTurnIndex(...args)
export const getSessionContextStats = (...args: Parameters<SessionsResource["getSessionContextStats"]>) => r().getSessionContextStats(...args)
export const getSessionHistory = (...args: Parameters<SessionsResource["getSessionHistory"]>) => r().getSessionHistory(...args)
export const tokenizePrompt = (
  ...args: Parameters<SessionsResource["tokenizePrompt"]>
): Promise<TokenizeResult> => r().tokenizePrompt(...args)
export const tokenizeMessages = (
  ...args: Parameters<SessionsResource["tokenizeMessages"]>
): Promise<TokenizeResult> => r().tokenizeMessages(...args)
export const getSessionCheckpoints = (
  ...args: Parameters<SessionsResource["getSessionCheckpoints"]>
): Promise<{ nodes: CheckpointNode[]; leaf_id: string | null }> => r().getSessionCheckpoints(...args)
export const checkoutSession = (...args: Parameters<SessionsResource["checkoutSession"]>) => r().checkoutSession(...args)
export const rewindSession = (...args: Parameters<SessionsResource["rewindSession"]>) => r().rewindSession(...args)
export const switchBranch = (...args: Parameters<SessionsResource["switchBranch"]>) => r().switchBranch(...args)
export const deleteSession = (...args: Parameters<SessionsResource["deleteSession"]>) => r().deleteSession(...args)
export const listBackgroundTasks = (...args: Parameters<SessionsResource["listBackgroundTasks"]>) => r().listBackgroundTasks(...args)
export const getBackgroundTask = (...args: Parameters<SessionsResource["getBackgroundTask"]>) => r().getBackgroundTask(...args)
export const stopBackgroundTask = (...args: Parameters<SessionsResource["stopBackgroundTask"]>) => r().stopBackgroundTask(...args)
export const probeSessionUrl = (...args: Parameters<SessionsResource["probeSessionUrl"]>) => r().probeSessionUrl(...args)
export const listDir = (...args: Parameters<SessionsResource["listDir"]>) => r().listDir(...args)
export const uploadFiles = (...args: Parameters<SessionsResource["uploadFiles"]>) => r().uploadFiles(...args)
export const deleteFile = (...args: Parameters<SessionsResource["deleteFile"]>) => r().deleteFile(...args)
export const writeFile = (...args: Parameters<SessionsResource["writeFile"]>) => r().writeFile(...args)
export const renameFile = (...args: Parameters<SessionsResource["renameFile"]>) => r().renameFile(...args)
export const copyFile = (...args: Parameters<SessionsResource["copyFile"]>) => r().copyFile(...args)
export const shareFile = (...args: Parameters<SessionsResource["shareFile"]>) => r().shareFile(...args)
export const getDownloadDirUrl = (...args: Parameters<SessionsResource["getDownloadDirUrl"]>) => r().getDownloadDirUrl(...args)
export const exportSession = (...args: Parameters<SessionsResource["exportSession"]>) => r().exportSession(...args)
export const previewImport = (
  ...args: Parameters<SessionsResource["previewImport"]>
): Promise<ImportPreview> => r().previewImport(...args)
export const importSession = (...args: Parameters<SessionsResource["importSession"]>) => r().importSession(...args)

export function getSessionExtraInfoByTask(taskId: string): Promise<SessionExtraInfo> {
  return apiFetch<SessionExtraInfo>(
    `/api/sessions/extra_info/by_task/${encodeURIComponent(taskId)}`,
  )
}

export type ConsoleRunState = "running" | "live" | "stale" | "interrupted" | "waiting" | "completed" | "failed"

export interface ConsoleSessionItem {
  id: string
  intent: string
  source: "chat" | "board_conversation" | "board_task"
  run_state: ConsoleRunState
  status: string
  created_at: string
  updated_at: string
  elapsed_seconds?: number
  turns_used?: number
  max_turns?: number
  user_id?: string | null
  username?: string | null
  display_name?: string | null
  model?: string | null
  solution_id?: string | null
}

export interface ConsoleUser {
  id: string
  username: string
  display_name?: string | null
}

export function listConsoleUsers(): Promise<{ items: ConsoleUser[] }> {
  return apiFetch<{ items: ConsoleUser[] }>("/api/sessions/console/users")
}

export interface ConsoleSessionsResult {
  items: ConsoleSessionItem[]
  total: number
  limit: number
  offset: number
}

export function listConsoleSessions(params: { limit: number; offset: number; run_state?: ConsoleRunState; target_user_id?: string; q?: string }): Promise<ConsoleSessionsResult> {
  const query = new URLSearchParams({ limit: String(params.limit), offset: String(params.offset) })
  if (params.run_state) query.set("run_state", params.run_state)
  if (params.target_user_id) query.set("target_user_id", params.target_user_id)
  if (params.q?.trim()) query.set("q", params.q.trim())
  return apiFetch<ConsoleSessionsResult>(`/api/sessions/console?${query.toString()}`)
}

export function stopConsoleSession(sessionId: string): Promise<{ status: string }> {
  return apiFetch<{ status: string }>(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, { method: "POST" })
}

export function resumeConsoleSession(sessionId: string): Promise<{ status: string; source?: string }> {
  return apiFetch<{ status: string; source?: string }>(`/api/sessions/${encodeURIComponent(sessionId)}/resume`, { method: "POST" })
}

export function listAnonymousSessions() {
  return getClient().sessions.listAnonymousSessions()
}

export function deleteAnonymousSession(sessionId: string) {
  return getClient().sessions.deleteAnonymousSession(sessionId)
}
