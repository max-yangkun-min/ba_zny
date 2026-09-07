/**
 * 专业设计任务会话的统一判据与入口。
 *
 * 专业设计（`blade elite-design create`）派的是一张看板任务，跑起来之后
 * 是一条 `agent_board_task` 会话。它和别的后台任务会话有一点根本不同：
 * 用户要自己点进去看原型、看演示、继续跟设计智能体聊。所以它必须留在左侧
 * 对话列表里，并且点开的是专业设计工作台整页，而不是普通聊天页。
 *
 * 判据放这一处，侧栏、项目页共用；别在各入口各写一份 `solution_id === ...`。
 */

export const ELITE_DESIGN_SOLUTION_ID = "elite-design"

interface SessionLike {
  session_type?: string
  solution_id?: string
  is_headless?: boolean
}

/** 这条会话是不是专业设计会话（看板派的，或历史上直接建的设计会话）。 */
export function isEliteDesignSession(session: SessionLike): boolean {
  return (session.solution_id ?? "") === ELITE_DESIGN_SOLUTION_ID
}

/**
 * 这条会话该不该出现在左侧对话列表里。
 *
 * 智能体自动执行的看板任务是后台运行现场，平时不进列表；人工接管的同类任务
 * （is_headless=false）和专业设计任务要显示。
 */
export function isSidebarVisibleSession(session: SessionLike): boolean {
  if (isEliteDesignSession(session)) return true
  return session.session_type !== "agent_board_task" || session.is_headless !== true
}

/** 专业设计工作台的整页路由（同源相对路径，离线部署与换机访问都成立）。 */
export function eliteDesignStudioPath(sessionId: string): string {
  return `/elite-design/${encodeURIComponent(sessionId)}`
}
