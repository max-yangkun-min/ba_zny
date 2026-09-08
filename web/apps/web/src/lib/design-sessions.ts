/**
 * 专业设计任务会话的统一判据与入口。
 *
 * 专业设计（`blade elite-design create`）派的是一张看板任务，跑起来之后是一条
 * `agent_board_task` 会话。它和别的看板任务会话有一点根本不同：用户要自己点进去
 * 看原型、看演示、继续跟设计智能体聊。所以服务端就以前台身份建它的会话
 * （`is_headless=False`，见 `_agent_board_task_runs.py` 的 `_is_elite_design_run`），
 * 它按普通会话的规则自然留在左侧对话列表里——前端不需要、也不应该再写一条
 * 「看板任务但要显示」的特判去盖上游。
 *
 * 这里只放"它跟普通对话不一样"的那部分：图标、打开方式、以及在会话树里的位置。
 */

export const ELITE_DESIGN_SOLUTION_ID = "elite-design"

/** 会话链接行和看板卡片都带 solution_id，两处的可空性不同，这里都收。 */
interface SessionLike {
  solution_id?: string | null
}

/** 这条会话是不是专业设计会话（看板派的，或历史上直接建的设计会话）。 */
export function isEliteDesignSession(session: SessionLike): boolean {
  return (session.solution_id ?? "") === ELITE_DESIGN_SOLUTION_ID
}

/**
 * 专业设计工作台的整页路由（同源相对路径，离线部署与换机访问都成立）。
 *
 * 挂在软件工厂项目下的设计会话用带项目号的地址，和 `/p/:id/chat/:sid` 一致；
 * 没有项目的（对话自己的任务看板派出来的）走不带项目的那条——`/p/{容器号}` 这个
 * 壳根本不存在，硬拼出来点进去是死链。两条路由都指向同一个工作台页。
 */
export function eliteDesignStudioPath(
  sessionId: string,
  projectId?: number | string | null,
): string {
  const session = encodeURIComponent(sessionId)
  if (projectId === undefined || projectId === null || `${projectId}`.trim() === "") {
    return `/elite-design/${session}`
  }
  return `/p/${encodeURIComponent(`${projectId}`)}/elite-design/${session}`
}
