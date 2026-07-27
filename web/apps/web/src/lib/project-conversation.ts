import { apiFetchResponse, sessionsApi } from "@/agent"

const API = "/api/agent-board"
const APP_DEV_SOLUTION_ID = "app-dev"

function projectPromptTitle(prompt: string) {
  const text = prompt.trim().replace(/\s+/g, " ")
  return text ? text.slice(0, 36) : "新对话"
}

/** Create a conversation and attach it to a software factory project. */
export async function createProjectConversation(
  projectId: number,
  prompt: string,
  workspaceMode: "shared_workspace" | "git_worktree" = "shared_workspace",
): Promise<string> {
  const solutionId = APP_DEV_SOLUTION_ID
  const bizRoleId = "default"
  const title = projectPromptTitle(prompt)
  const sessionResp = await apiFetchResponse("/api/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      intent: "",
      solution_id: solutionId,
      biz_role_id: bizRoleId,
    }),
  })
  if (!sessionResp.ok) throw new Error("创建项目对话失败")
  const { session_id: sessionId } = (await sessionResp.json()) as { session_id: string }
  const registerResp = await apiFetchResponse(`${API}/projects/${projectId}/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      session_id: sessionId,
      session_type: "conversation",
      label: title,
      solution_id: solutionId,
      biz_role_id: bizRoleId,
      workspace_mode: workspaceMode,
    }),
  })
  if (!registerResp.ok) {
    // 一并删掉建会话时创建的默认工作区目录，避免每次重试都留下无人认领的空目录。
    await sessionsApi
      .deleteSession(sessionId, { deleteWorkspace: true })
      .catch(() => undefined)
    throw new Error("关联项目对话失败")
  }
  return sessionId
}

/** Delete a project conversation; files in the project folder are kept. */
export async function deleteProjectSession(
  projectId: number,
  sessionId: string,
): Promise<void> {
  const response = await apiFetchResponse(
    `${API}/projects/${projectId}/sessions/${sessionId}`,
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
