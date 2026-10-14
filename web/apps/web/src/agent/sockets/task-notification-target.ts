import { BladeApiError } from "@blade-hq/agent-client"
import { factoryProjectSessionPath } from "@/lib/factory-project-navigation"
import { solutionRouteSegment } from "@/lib/solution-route"
import { getClient } from "../api/client"

export interface TaskNotificationTarget {
  title: string
  path: string
}

/** Read authoritative ownership, including sessions absent from Web's list cache. */
export async function resolveTaskNotificationTarget(sessionId: string): Promise<TaskNotificationTarget | null> {
  const client = getClient()
  const session = await client.sessions.getSession(sessionId)
  if (session.initiator === "sdk" || session.initiator === "unknown") return null
  if (session.chat_group_id) {
    const group = (await client.chatGroups.list()).find((item) => item.id === session.chat_group_id)
    if (!group || group.initiator === "sdk") return null
  }
  const id = encodeURIComponent(sessionId)
  const solutionId = session.solution_id
  // Missing ownership/solution information must not turn into an ordinary chat link.
  if (!solutionId) return null
  let path = solutionId === "general_chat"
    ? `/chat/${id}`
    : `/sol/${solutionRouteSegment(solutionId)}/sess/${id}`
  if (solutionId === "app-dev") {
    try {
      const project = await client.json<{ id: number; owner_session_id?: string | null }>(
        "GET", `/api/agent-board/sessions/${id}/board-project`,
      )
      if (!project.owner_session_id) path = factoryProjectSessionPath(project.id, sessionId)
    } catch (error) {
      // A factory conversation can exist before its project has been created.
      if (!(error instanceof BladeApiError) || error.status !== 404) throw error
    }
  }
  return { title: session.intent?.trim() || "会话", path }
}
