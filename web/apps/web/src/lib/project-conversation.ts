import { apiFetchResponse, sessionsApi } from "@/agent"
import { AGENT_BOARD_API } from "@/components/agent-board/api/base"

const APP_DEV_SOLUTION_ID = "app-dev"

export async function createProjectConversation(
  projectId: number,
  _prompt: string,
): Promise<string> {
  const solutionId = APP_DEV_SOLUTION_ID
  const bizRoleId = "default"
  const { session_id: sessionId } = await sessionsApi.createSessionWithRequest({
    intent: "",
    solution_id: solutionId,
    biz_role_id: bizRoleId,
  })
  const registerResp = await apiFetchResponse(`${AGENT_BOARD_API}/projects/${projectId}/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      session_id: sessionId,
      session_type: "conversation",
      label: "未命名",
      solution_id: solutionId,
      biz_role_id: bizRoleId,
    }),
  })
  if (!registerResp.ok) {
    await sessionsApi
      .deleteSession(sessionId, { deleteWorkspace: true })
      .catch(() => undefined)
    throw new Error("关联项目对话失败")
  }
  return sessionId
}

export async function deleteProjectSession(
  projectId: number,
  sessionId: string,
): Promise<void> {
  const response = await apiFetchResponse(
    `${AGENT_BOARD_API}/projects/${projectId}/sessions/${sessionId}`,
    { method: "DELETE" },
  )
  if (!response.ok) {
    const detail = await response
      .json()
      .then((body) => (typeof body?.detail === "string" ? body.detail : ""))
      .catch(() => "")
    throw new Error(detail || "删除对话失败")
  }
}
