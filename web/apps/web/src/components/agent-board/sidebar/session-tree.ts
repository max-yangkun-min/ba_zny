import { isEliteDesignSession } from "@/lib/design-sessions"

export interface SidebarProject {
  id: number
  name: string
  description: string
  user_id?: string
  owner_display_name?: string | null
  owner_username?: string | null
  workspace_path?: string
  is_favorite?: boolean
  created_at: string
  updated_at: string
}

export interface SidebarSession {
  session_id: string
  session_type: string
  label: string
  solution_id?: string
  biz_role_id: string
  created_at: string
  is_headless?: boolean
  board_task_id?: number | null
  board_task_origin_session_id?: string | null
  owner_user_id?: string | null
  owner_username?: string | null
  owner_display_name?: string | null
}

export interface FactorySessionTree {
  roots: SidebarSession[]
  childrenByParent: Map<string, SidebarSession[]>
  parentOf: Map<string, string>
}

function keepLatestDesignSessionPerTask(sessions: SidebarSession[]): SidebarSession[] {
  const latestByTask = new Map<number, SidebarSession>()
  for (const session of sessions) {
    if (!isEliteDesignSession(session) || session.board_task_id == null) continue
    const current = latestByTask.get(session.board_task_id)
    if (!current || Date.parse(session.created_at) > Date.parse(current.created_at)) {
      latestByTask.set(session.board_task_id, session)
    }
  }
  if (latestByTask.size === 0) return sessions
  return sessions.filter((session) => {
    if (!isEliteDesignSession(session) || session.board_task_id == null) return true
    return latestByTask.get(session.board_task_id) === session
  })
}

export function buildFactorySessionTree(input: SidebarSession[]): FactorySessionTree {
  const sessions = keepLatestDesignSessionPerTask(input)
  const byId = new Map(sessions.map((session) => [session.session_id, session]))
  const parentOf = new Map<string, string>()
  for (const session of sessions) {
    if (isEliteDesignSession(session)) continue
    const parentId = session.board_task_origin_session_id
    if (!parentId || parentId === session.session_id || !byId.has(parentId)) continue
    let cursor: string | undefined = parentId
    const walked = new Set<string>([session.session_id])
    while (cursor && !walked.has(cursor)) {
      walked.add(cursor)
      cursor = byId.get(cursor)?.board_task_origin_session_id ?? undefined
    }
    if (cursor) continue
    parentOf.set(session.session_id, parentId)
  }

  const childrenByParent = new Map<string, SidebarSession[]>()
  const roots: SidebarSession[] = []
  for (const session of sessions) {
    const parentId = parentOf.get(session.session_id)
    if (!parentId) {
      roots.push(session)
      continue
    }
    const siblings = childrenByParent.get(parentId)
    if (siblings) siblings.push(session)
    else childrenByParent.set(parentId, [session])
  }
  return { roots, childrenByParent, parentOf }
}

export function factorySessionAncestors(tree: FactorySessionTree, sessionId: string) {
  const ancestors: string[] = []
  let cursor = tree.parentOf.get(sessionId)
  while (cursor) {
    ancestors.push(cursor)
    cursor = tree.parentOf.get(cursor)
  }
  return ancestors
}

export function canDeleteFactoryProject(ownerUserId?: string, currentUserId?: string) {
  return Boolean(ownerUserId && currentUserId && ownerUserId === currentUserId)
}

export function isInvitedFactoryProject(ownerUserId?: string, currentUserId?: string) {
  return Boolean(ownerUserId && currentUserId && ownerUserId !== currentUserId)
}

export function factoryProjectOwnerLabel(project: {
  owner_display_name?: string | null
  owner_username?: string | null
}): string {
  return project.owner_display_name?.trim() || project.owner_username?.trim() || "他人"
}

export function isFactoryProjectQuery(queryKey: readonly unknown[], projectId: number) {
  return (
    queryKey[0] === "agent-board" &&
    queryKey[1] !== "projects" &&
    queryKey.slice(2).some((value) => String(value) === String(projectId))
  )
}

export function projectInitial(name: string) {
  return Array.from(name.trim())[0] ?? "项"
}

export function sessionIsVisible(session: SidebarSession) {
  return session.session_type !== "agent_board_task" || session.is_headless !== true
}

export function shouldShowFactoryDrafts(collapsed: boolean, draftCount: number) {
  return !collapsed && draftCount > 0
}
