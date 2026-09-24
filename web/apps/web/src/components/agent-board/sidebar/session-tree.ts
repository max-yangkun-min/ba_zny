import { isEliteDesignSession } from "@/lib/design-sessions"

export interface SidebarProject {
  id: number
  name: string
  description: string
  user_id?: string
  /** 创建者展示名/登录名。列表接口已经在下发，用来标"谁邀请的"。 */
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
  /** 用户自己开的对话；看板任务会话不在这里，它们挂在各自的发起对话下面 */
  roots: SidebarSession[]
  childrenByParent: Map<string, SidebarSession[]>
  parentOf: Map<string, string>
}

/**
 * 一张设计卡片只留最新那条会话。
 *
 * 返工会为同一张卡片建一条新会话，旧的那条会话链接行仍然留着。设计会话是要显示
 * 在对话列表里的，不收敛的话每返工一次就多一行；用户点进旧的那条还能继续聊，而
 * `status` / `export` / 再返工都顺着卡片解析到最新那条，两边说的不是同一件事。
 * 卡片指针永远指向最新一代，所以按 board_task_id 取 created_at 最新的即可。
 */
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

/**
 * 把一个项目的会话列表收成两层以上的树：看板任务会话挂到发起它的那次对话下面。
 * 发起对话不在本项目列表里（被移出项目、任务是在看板上直接建的）时，这条会话
 * 仍然当根节点显示——宁可多一行，也不能让它整个消失、没法点进去。
 */
export function buildFactorySessionTree(input: SidebarSession[]): FactorySessionTree {
  const sessions = keepLatestDesignSessionPerTask(input)
  const byId = new Map(sessions.map((session) => [session.session_id, session]))
  const parentOf = new Map<string, string>()
  for (const session of sessions) {
    // 专业设计任务是用户自己要点进去干活的地方，不是"围观后台执行现场"。挂到
    // 发起对话下面就会被默认收起的「展开看板对话」藏起来，等于没显示——它按
    // 根节点直接排在对话列表里。
    if (isEliteDesignSession(session)) continue
    const parentId = session.board_task_origin_session_id
    if (!parentId || parentId === session.session_id || !byId.has(parentId)) continue
    // 顺着父链往上走一遍：绕回自己说明数据成了环，这时当它没有父节点，
    // 否则环上的会话谁都不是根，整组都会从侧栏里消失。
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

/** 从某个会话一路往上取到根，用来在选中看板对话时自动展开它的祖先。 */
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

/**
 * 这个项目是不是"别人建好、邀请我加入"的。
 *
 * 项目列表接口只返回我有成员身份的项目（owner 或 member），所以创建者不是我
 * 就等于我是被邀请进来的。判据跟 `canDeleteFactoryProject` 同源，都只比
 * `user_id`——两者分开写会漂移，出现"标签说别人邀请、删除入口却给我"之类
 * 自相矛盾的界面。
 */
export function isInvitedFactoryProject(ownerUserId?: string, currentUserId?: string) {
  return Boolean(ownerUserId && currentUserId && ownerUserId !== currentUserId)
}

/**
 * 项目**创建者**的展示名。
 *
 * 优先展示名，其次登录名，都取不到才退回"他人"——列表接口偶尔拿不到用户资料
 * （账号已删、user 表查不到）时不能让标签空成"邀请"两个字。跟 AppDevPage 上
 * 「创建者：X」的兜底顺序保持一致，同一份数据别在两处呈现成不同的人。
 *
 * 注意它拿到的只有 owner，拿不到"是谁把我加进来的"：台账里成员记录有
 * `added_by`，但项目列表接口不下发。所以这个值只能用来描述创建者，
 * 不要拿去说"某某邀请了你"——同一个项目里任何成员都能加人，Bob 把 Charlie
 * 加进 Alice 的项目时，Charlie 看到的创建者是 Alice，而"邀请人"是 Bob。
 */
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
  // 智能体自动执行的看板任务是后台运行现场，不放进左侧对话列表；人工接管的
  // 同类任务、以及以前台身份建会话的专业设计任务（is_headless=false）仍需显示。
  return session.session_type !== "agent_board_task" || session.is_headless !== true
}

export function shouldShowFactoryDrafts(collapsed: boolean, draftCount: number) {
  return !collapsed && draftCount > 0
}
