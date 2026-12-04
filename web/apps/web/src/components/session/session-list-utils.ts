import type { SessionInfo } from "@/agent"
import {
  SESSION_GROUP_LABELS,
  SESSION_GROUPS,
  getSessionGroup,
  getSessionTimestamp,
  shouldShowSessionInHistory,
  type SessionGroupKey,
} from "@/agent/components/session/session-utils"
import { solutionRouteSegment } from "@/lib/solution-route"

export interface SessionGroupView {
  key: "pinned" | SessionGroupKey | string
  label: string
  sessions: SessionInfo[]
}

export const GENERAL_CHAT_SOLUTION_ID = "general_chat"

export const PERSONAL_ASSISTANT_SOLUTION_ID = "personal-assistant"
/** 个人助手创建会话时把 `personal-agent:<会话 ID> <标题>` 写进 intent。 */
export const PERSONAL_AGENT_INTENT_PREFIX = "personal-agent:"

/**
 * 个人助手会话的 intent 形如 `personal-agent:<uuid> 我的助手`，直接展示会把内部
 * 会话 ID 暴露给用户。这里只取 ID 后面的标题部分；没有标题时返回空串，
 * 不是个人助手会话时返回 null。
 */
export function getPersonalAgentIntentTitle(intent: string | null | undefined) {
  const normalized = intent?.trim()
  if (!normalized?.startsWith(PERSONAL_AGENT_INTENT_PREFIX)) return null
  const rest = normalized.slice(PERSONAL_AGENT_INTENT_PREFIX.length).trim()
  const separator = rest.indexOf(" ")
  // 有分隔符才说明后面跟了标题；只剩 ID 时返回空串表示「没有标题」。
  return separator < 0 ? "" : rest.slice(separator + 1).trim()
}

/**
 * 同时看 Solution 和 intent 前缀，避免把标题恰好以 `personal-agent:` 开头的
 * 普通会话当成个人助手会话改写。
 */
export function isPersonalAgentSession(
  session: Pick<SessionInfo, "intent" | "solution_id">,
) {
  return (
    session.solution_id?.trim() === PERSONAL_ASSISTANT_SOLUTION_ID &&
    getPersonalAgentIntentTitle(session.intent) !== null
  )
}

export function getSessionTitleWithoutInternalId(
  session: Pick<SessionInfo, "intent" | "solution_id">,
  fallback = "未命名对话",
) {
  // 标题裁剪只看 intent 形态：只要是 `personal-agent:<uuid> title`，就不能把
  // 内部 ID 露给用户，哪怕这条数据没带 solution_id。角色识别才要求 Solution。
  const title = getPersonalAgentIntentTitle(session.intent)
  if (title !== null) return title || fallback
  return session.intent?.trim() || fallback
}

/**
 * 把用户编辑后的标题写回 intent 时保留 `personal-agent:<id>` 前缀，否则角色标签和
 * 主助手置顶都会因为认不出这条会话而失效。
 */
export function withPersonalAgentIntentPrefix(
  session: Pick<SessionInfo, "intent" | "solution_id">,
  title: string,
) {
  const nextTitle = title.trim()
  if (getPersonalAgentIntentTitle(session.intent) === null) return nextTitle
  const identity = session.intent.trim().slice(PERSONAL_AGENT_INTENT_PREFIX.length)
  const sessionKey = identity.split(" ")[0]?.trim()
  if (!sessionKey) return nextTitle
  return `${PERSONAL_AGENT_INTENT_PREFIX}${sessionKey} ${nextTitle}`.trim()
}

/** 个人助手会话的角色；非个人助手会话返回 null。 */
export type PersonalAgentRole = "main" | "worker" | "display"

export function getPersonalAgentRole(
  session: Pick<SessionInfo, "intent" | "solution_id" | "biz_role_id">,
): PersonalAgentRole | null {
  if (!isPersonalAgentSession(session)) return null
  const role = session.biz_role_id?.trim()
  return role === "main" || role === "worker" || role === "display" ? role : null
}

/** 主助手固定排第一，其余保持调用方给的顺序（服务端已按更新时间倒序）。 */
export function sortPersonalAgentSessions(sessions: SessionInfo[]) {
  const isMain = (session: SessionInfo) => getPersonalAgentRole(session) === "main"
  return [...sessions].sort((left, right) => Number(isMain(right)) - Number(isMain(left)))
}

export type SessionSolutionSelection =
  | {
      kind: "published"
      solutionId: string
      solutionRef: NonNullable<SessionInfo["solution_ref"]>
    }
  | { kind: "snapshot"; solutionId: string; snapshotSessionId: string }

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

  if (!solutionId || isGeneralChatSolutionId(solutionId)) {
    return (
      isGeneralChatSolutionId(sessionSolutionId) ||
      !sessionSolutionId
    )
  }

  if (selectedSolution?.kind === "published") {
    return solutionRefsMatch(session.solution_ref, selectedSolution.solutionRef)
  }

  return session.solution_ref == null && sessionSolutionId === solutionId
}

export function filterSessionsBySelectedSolution(
  sessions: SessionInfo[],
  selectedSolution: SessionSolutionSelection | null,
) {
  return sessions
    .filter(shouldShowSessionInHistory)
    .filter((session) => sessionMatchesSelectedSolution(session, selectedSolution))
}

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

// Offset pages can overlap when sessions are updated between requests.
export function mergeActivitySessionPages(pages: readonly { items: SessionInfo[] }[]): SessionInfo[] {
  const byId = new Map<string, SessionInfo>()
  for (const { items } of pages) {
    for (const session of items) {
      const previous = byId.get(session.id)
      if (!previous || getSessionTimestamp(session) > getSessionTimestamp(previous)) {
        byId.set(session.id, session)
      }
    }
  }
  return [...byId.values()].sort((left, right) => getSessionTimestamp(right) - getSessionTimestamp(left))
}
export function groupFlatSessions(sessions: SessionInfo[]): SessionGroupView[] {
  const pinned = sessions.filter((session) => session.is_pinned)
  const recent = sessions.filter((session) => !session.is_pinned)
  return [
    ...(pinned.length ? [{ key: "pinned", label: "置顶", sessions: pinned }] : []),
    ...(recent.length ? [{ key: "recent", label: "", sessions: recent }] : []),
  ]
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
