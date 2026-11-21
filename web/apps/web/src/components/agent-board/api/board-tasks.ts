import { apiFetchResponse } from "@/agent"
import { AGENT_BOARD_API } from "./base"
import type { BoardTask, BoardTaskEvent, CreateBoardTaskPayload, ProjectTaskSummary } from "./types"

export async function fetchBoardTasks(projectId: string | number): Promise<BoardTask[]> {
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/projects/${projectId}/board-tasks`)
  if (!resp.ok) throw new Error("项目任务加载失败")
  return resp.json()
}

export async function fetchBoardTaskSummary(): Promise<ProjectTaskSummary[]> {
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/board-task-summary`)
  if (!resp.ok) throw new Error("项目任务摘要加载失败")
  const data: { projects: ProjectTaskSummary[] } = await resp.json()
  return data.projects
}

export async function createBoardTask(
  projectId: string | number,
  payload: CreateBoardTaskPayload,
): Promise<BoardTask> {
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/projects/${projectId}/board-tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) throw new Error(await resp.text())
  return resp.json()
}

export async function updateBoardTask(
  projectId: string | number,
  taskId: number,
  payload: Record<string, unknown>,
): Promise<BoardTask> {
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/projects/${projectId}/board-tasks/${taskId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) throw new Error(await resp.text())
  return resp.json()
}

export async function startBoardTask(
  projectId: string | number,
  taskId: number,
): Promise<{ session_id: string }> {
  const resp = await apiFetchResponse(
    `${AGENT_BOARD_API}/projects/${projectId}/board-tasks/${taskId}/start`,
    { method: "POST" },
  )
  if (!resp.ok) {
    const body = await resp.json().catch(() => ({ detail: "发起任务失败" }))
    throw new Error(body.detail ?? "发起任务失败")
  }
  return resp.json()
}

export async function reworkBoardTask(projectId: string, taskId: number, message: string): Promise<BoardTask> {
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/projects/${projectId}/board-tasks/${taskId}/rework`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message }),
  })
  if (!resp.ok) throw new Error((await resp.json().catch(() => null))?.detail || "继续追问失败")
  return resp.json()
}

export interface BoardTaskCleanupResult {
  removed?: boolean
  workspace_path?: string
  deleted?: boolean
}

export async function cleanUpBoardTask(
  projectId: string,
  taskId: number,
  action: "cleanup" | "delete",
): Promise<BoardTaskCleanupResult> {
  const url = `${AGENT_BOARD_API}/projects/${projectId}/board-tasks/${taskId}`
  const resp = action === "delete"
    ? await apiFetchResponse(url, { method: "DELETE" })
    : await apiFetchResponse(`${url}/cleanup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirm_dirty: true }),
      })
  if (!resp.ok) throw new Error((await resp.json().catch(() => null))?.detail || "操作失败，请重试")
  return resp.json()
}

export async function addBoardTaskComment(
  projectId: string | number,
  taskId: number,
  message: string,
): Promise<BoardTask> {
  const resp = await apiFetchResponse(
    `${AGENT_BOARD_API}/projects/${projectId}/board-tasks/${taskId}/comments`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message }),
    },
  )
  if (!resp.ok) throw new Error(await resp.text())
  return resp.json()
}

export async function fetchBoardTaskEvents(
  projectId: string | number,
  taskId: number,
): Promise<BoardTaskEvent[]> {
  const resp = await apiFetchResponse(
    `${AGENT_BOARD_API}/projects/${projectId}/board-tasks/${taskId}/events`,
  )
  if (!resp.ok) return []
  return resp.json()
}

export function buildTaskChatDraft(task: Pick<BoardTask, "id" | "title" | "description">): string {
  const lines = [`请处理看板任务 #${task.id}：${task.title.trim()}`]
  const description = task.description.trim()
  if (description) {
    lines.push("", "任务内容：", description)
  }
  return lines.join("\n")
}
