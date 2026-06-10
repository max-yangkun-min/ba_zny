import type { SessionsResource } from "../../client/resources/sessions"
import { apiFetch, getClient } from "./client"
export type * from "../../client/resources/sessions"

export interface SessionExtraInfo {
  session_id?: string | null
  extra?: Record<string, unknown> | null
  created_at?: string
  updated_at?: string
}

const r = (): SessionsResource => getClient().sessions

export const listSessions = (...args: Parameters<SessionsResource["listSessions"]>) => r().listSessions(...args)
export const listSessionsPaginated = (...args: Parameters<SessionsResource["listSessionsPaginated"]>) => r().listSessionsPaginated(...args)
export const listSessionsWithSkillData = (...args: Parameters<SessionsResource["listSessionsWithSkillData"]>) => r().listSessionsWithSkillData(...args)
export const createSession = (...args: Parameters<SessionsResource["createSession"]>) => r().createSession(...args)
export const createSessionWithRequest = (...args: Parameters<SessionsResource["createSessionWithRequest"]>) => r().createSessionWithRequest(...args)
export const getSession = (...args: Parameters<SessionsResource["getSession"]>) => r().getSession(...args)
export const updateSession = (...args: Parameters<SessionsResource["updateSession"]>) => r().updateSession(...args)
export const pinSession = (...args: Parameters<SessionsResource["pinSession"]>) => r().pinSession(...args)
export const startReplaySession = (...args: Parameters<SessionsResource["startReplaySession"]>) => r().startReplaySession(...args)
export const updateReplaySession = (...args: Parameters<SessionsResource["updateReplaySession"]>) => r().updateReplaySession(...args)
export const updateSharing = (...args: Parameters<SessionsResource["updateSharing"]>) => r().updateSharing(...args)
export const updateSessionMemory = (...args: Parameters<SessionsResource["updateSessionMemory"]>) => r().updateSessionMemory(...args)
export const createShare = (...args: Parameters<SessionsResource["createShare"]>) => r().createShare(...args)
export const revokeShare = (...args: Parameters<SessionsResource["revokeShare"]>) => r().revokeShare(...args)
export const getSharedSession = (...args: Parameters<SessionsResource["getSharedSession"]>) => r().getSharedSession(...args)
export const getSessionTasks = (...args: Parameters<SessionsResource["getSessionTasks"]>) => r().getSessionTasks(...args)
export const getSessionTurns = (...args: Parameters<SessionsResource["getSessionTurns"]>) => r().getSessionTurns(...args)
export const getSessionContextStats = (...args: Parameters<SessionsResource["getSessionContextStats"]>) => r().getSessionContextStats(...args)
export const getSessionHistory = (...args: Parameters<SessionsResource["getSessionHistory"]>) => r().getSessionHistory(...args)
export const tokenizePrompt = (...args: Parameters<SessionsResource["tokenizePrompt"]>) => r().tokenizePrompt(...args)
export const tokenizeMessages = (...args: Parameters<SessionsResource["tokenizeMessages"]>) => r().tokenizeMessages(...args)
export const getSessionCheckpoints = (...args: Parameters<SessionsResource["getSessionCheckpoints"]>) => r().getSessionCheckpoints(...args)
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
export const previewImport = (...args: Parameters<SessionsResource["previewImport"]>) => r().previewImport(...args)
export const importSession = (...args: Parameters<SessionsResource["importSession"]>) => r().importSession(...args)

export function getSessionExtraInfoByTask(taskId: string): Promise<SessionExtraInfo> {
  return apiFetch<SessionExtraInfo>(
    `/api/sessions/extra_info/by_task/${encodeURIComponent(taskId)}`,
  )
}
