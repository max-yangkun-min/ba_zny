import type { SessionInfo } from "@/agent"
import {
  SESSION_GROUP_LABELS,
  SESSION_GROUPS,
  getSessionGroup,
  getSessionTimestamp,
  shouldShowSessionInHistory,
  type SessionGroupKey,
} from "./session-utils"
import { solutionRouteSegment } from "@/lib/solution-route"

export interface SessionGroupView {
  key: "pinned" | SessionGroupKey | string
  label: string
  sessions: SessionInfo[]
}

export const GENERAL_CHAT_SOLUTION_ID = "general_chat"

export type SessionSolutionSelection =
  | {
      kind: "published"
      solutionId: string
      solutionRef: NonNullable<SessionInfo["solution_ref"]>
    }
  | { kind: "snapshot"; solutionId: string; snapshotSessionId: string }
  | { kind: "legacy"; solutionId: string }

export function isGeneralChatSolutionId(solutionId: string | null | undefined) {
  return solutionId?.trim() === GENERAL_CHAT_SOLUTION_ID
}

function formatMonthGroupLabel(timestamp: number): string {
  const date = new Date(timestamp)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, "0")
  return `${year}-${month}`
}

function solutionRefsMatch(
  left: SessionInfo["solution_ref"],
  right: SessionInfo["solution_ref"],
) {
  if (!left || !right || left.source !== right.source) return false
  if (left.source === "builtin" && right.source === "builtin") {
    return left.name === right.name
  }
  return (
    left.source === "hub" &&
    right.source === "hub" &&
    left.org === right.org &&
    left.name === right.name
  )
}

export function sessionMatchesSelectedSolution(
  session: SessionInfo,
  selectedSolution: SessionSolutionSelection | null,
) {
  const solutionId = selectedSolution?.solutionId ?? null
  const sessionSolutionId = session.solution_id?.trim() || null
  const templateId = session.template_id?.trim() || null

  if (!solutionId || isGeneralChatSolutionId(solutionId)) {
    return (
      isGeneralChatSolutionId(sessionSolutionId) ||
      (!sessionSolutionId && (templateId == null || templateId === "default"))
    )
  }

  if (selectedSolution?.kind === "published") {
    return solutionRefsMatch(session.solution_ref, selectedSolution.solutionRef)
  }

  if (selectedSolution?.kind === "snapshot") {
    return session.solution_ref == null && sessionSolutionId === solutionId
  }

  return sessionSolutionId === solutionId || (!sessionSolutionId && templateId === solutionId)
}

export function filterSessionsBySelectedSolution(
  sessions: SessionInfo[],
  selectedSolution: SessionSolutionSelection | null,
) {
  return sessions
    .filter(shouldShowSessionInHistory)
    .filter((session) => sessionMatchesSelectedSolution(session, selectedSolution))
}

/** Show the current session even when it lies beyond the loaded created_at pages. */
export function withCurrentSession(sessions: SessionInfo[], current: SessionInfo | undefined): SessionInfo[] {
  if (!current || !shouldShowSessionInHistory(current)) return sessions
  const index = sessions.findIndex((session) => session.id === current.id)
  if (index < 0) return [...sessions, current]
  const cached = sessions[index]
  if (getSessionTimestamp(cached) > getSessionTimestamp(current)) return sessions
  const next = [...sessions]
  next[index] = current
  return next
}

export function getSelectedSolutionFromSession(
  session: SessionInfo | null | undefined,
): SessionSolutionSelection | null {
  const solutionId = session?.solution_id?.trim()
  if (session && solutionId && !isGeneralChatSolutionId(solutionId)) {
    return createSolutionSelection(solutionId, session?.solution_ref, session.id)
  }

  const templateId = session?.template_id?.trim()
  if (templateId && templateId !== "default") {
    return { kind: "legacy", solutionId: templateId }
  }

  return null
}

export function createSolutionSelection(
  solutionId: string,
  solutionRef: SessionInfo["solution_ref"],
  snapshotSessionId: string,
): SessionSolutionSelection {
  if (solutionRef) {
    return { kind: "published", solutionId, solutionRef }
  }
  return { kind: "snapshot", solutionId, snapshotSessionId }
}

export function getSessionRoute(session: SessionInfo) {
  return getSolutionSessionRoute(session.solution_id, session.id)
}

export function getSessionFileRoute(session: SessionInfo, path: string, name: string) {
  const params = new URLSearchParams({ file: path, name })
  return `${getSessionRoute(session)}?${params.toString()}`
}

export function getSolutionSessionRoute(
  solutionId: string | null | undefined,
  sessionId: string,
) {
  return solutionId && !isGeneralChatSolutionId(solutionId)
    ? `/sol/${solutionRouteSegment(solutionId)}/sess/${sessionId}`
    : `/chat/${sessionId}`
}

export function findNextSessionForSelectedSolution(
  sessions: SessionInfo[],
  deletedSessionId: string,
  selectedSolution: SessionSolutionSelection | null,
) {
  return filterSessionsBySelectedSolution(sessions, selectedSolution).find(
    (session) => session.id !== deletedSessionId,
  )
}

export function groupSessionsByTime(
  sessions: SessionInfo[],
  options: { includePinned?: boolean; monthGroupOlder?: boolean } = {},
): SessionGroupView[] {
  const includePinned = options.includePinned ?? false
  const monthGroupOlder = options.monthGroupOlder ?? false
  const sortedSessions = [...sessions].sort((left, right) => {
    if (!includePinned) {
      return getSessionTimestamp(right) - getSessionTimestamp(left)
    }
    if (left.is_pinned !== right.is_pinned) {
      return left.is_pinned ? -1 : 1
    }
    if (left.is_pinned && right.is_pinned) {
      const leftPinned = left.pinned_at ? Date.parse(left.pinned_at) : 0
      const rightPinned = right.pinned_at ? Date.parse(right.pinned_at) : 0
      if (rightPinned !== leftPinned) {
        return rightPinned - leftPinned
      }
    }
    return getSessionTimestamp(right) - getSessionTimestamp(left)
  })
  const now = new Date()
  const buckets: Record<SessionGroupKey, SessionInfo[]> = {
    today: [],
    yesterday: [],
    week: [],
    older: [],
  }
  const pinnedSessions: SessionInfo[] = []

  for (const session of sortedSessions) {
    if (includePinned && session.is_pinned) {
      pinnedSessions.push(session)
      continue
    }
    buckets[getSessionGroup(getSessionTimestamp(session), now)].push(session)
  }

  const result: SessionGroupView[] = []
  if (includePinned && pinnedSessions.length > 0) {
    result.push({ key: "pinned", label: "置顶", sessions: pinnedSessions })
  }
  for (const key of SESSION_GROUPS) {
    if (buckets[key].length === 0) continue
    // 旧会话可按 YYYY-MM 拆成月份分组（原型样式），其余时间桶保持原标签。
    if (key === "older" && monthGroupOlder) {
      let currentMonth: string | null = null
      for (const session of buckets[key]) {
        const monthLabel = formatMonthGroupLabel(getSessionTimestamp(session))
        if (monthLabel !== currentMonth) {
          currentMonth = monthLabel
          result.push({ key: monthLabel, label: monthLabel, sessions: [] })
        }
        result[result.length - 1].sessions.push(session)
      }
      continue
    }
    result.push({ key, label: SESSION_GROUP_LABELS[key], sessions: buckets[key] })
  }
  return result
}
