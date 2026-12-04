import type { MessageRef } from "@blade-hq/agent-client"
import { apiFetchResponse, type PublishedApp } from "@/agent"
import { type FactoryProject, toFactoryProject } from "@/lib/factory-projects"
import type {
  AgentBoardProject,
  AgentBoardSession,
  AgentConfig,
  AssignableUser,
  FactoryDraftSession,
  ProjectMember,
} from "./types"
import { AGENT_BOARD_API } from "./base"

export { AGENT_BOARD_API }

async function responseDetail(resp: Response): Promise<string> {
  const body: unknown = await resp.json().catch(() => null)
  return body && typeof body === "object" && "detail" in body && typeof body.detail === "string"
    ? body.detail
    : ""
}

export async function fetchProject(id: string | number): Promise<AgentBoardProject> {
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/projects/${id}`)
  if (!resp.ok) throw new Error("项目加载失败")
  return resp.json()
}

export async function updateProject(
  id: number,
  payload: { name: string; description: string },
): Promise<void> {
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/projects/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
  if (!resp.ok) throw new Error("项目更新失败")
}

export class ProjectDeleteError extends Error {
  status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export async function deleteProject(id: number): Promise<void> {
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/projects/${id}`, { method: "DELETE" })
  if (resp.ok) return
  const detail = await responseDetail(resp)
  throw new ProjectDeleteError(
    resp.status,
    detail || (resp.status === 404 ? "项目不存在或你无权删除" : "项目删除失败，请重试"),
  )
}

export async function setProjectPinned(id: number, isPinned: boolean): Promise<FactoryProject> {
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/projects/${id}/favorite`, {
    method: isPinned ? "PUT" : "DELETE",
  })
  if (!resp.ok) throw new Error(isPinned ? "置顶失败" : "取消置顶失败")
  const project = toFactoryProject(await resp.json())
  if (!project) throw new Error("项目状态读取失败")
  return project
}

export interface CreateProjectPayload {
  description: string
  create_mode: "blank"
  model?: string
  enable_thinking?: boolean
  member_user_ids?: string[]
  template_name?: string
  original_requirement?: string
  reasoning_level?: string
  refs?: MessageRef[]
}

export async function createProject(
  payload: CreateProjectPayload,
  files?: File[],
  importZip?: File,
): Promise<FactoryProject> {
  const formData = new FormData()
  formData.append("description", payload.description)
  formData.append("create_mode", payload.create_mode)
  if (payload.model) formData.append("model", payload.model)
  if (payload.enable_thinking != null) {
    formData.append("enable_thinking", String(payload.enable_thinking))
  }
  if (payload.member_user_ids && payload.member_user_ids.length > 0) {
    formData.append("member_user_ids", JSON.stringify(payload.member_user_ids))
  }
  if (payload.template_name) formData.append("template_name", payload.template_name)
  if (payload.original_requirement) {
    formData.append("original_requirement", payload.original_requirement)
  }
  if (payload.reasoning_level) {
    formData.append("reasoning_level", payload.reasoning_level)
  }
  if (payload.refs !== undefined) formData.append("refs", JSON.stringify(payload.refs))
  if (files) {
    for (const file of files) {
      formData.append("files", file, file.webkitRelativePath || file.name)
    }
  }
  if (importZip) {
    formData.append("import_zip", importZip, importZip.name)
  }
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/projects`, { method: "POST", body: formData })
  if (!resp.ok) {
    const body = await resp.json().catch(() => ({ detail: "创建失败" }))
    throw new Error(body.detail ?? "创建失败")
  }
  return resp.json()
}

export async function fetchProjectSessions(projectId: string | number): Promise<AgentBoardSession[]> {
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/projects/${projectId}/sessions`)
  if (!resp.ok) throw new Error("项目对话加载失败")
  return resp.json()
}

export async function fetchFactoryDrafts(): Promise<FactoryDraftSession[]> {
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/drafts`)
  if (!resp.ok) throw new Error("读取草稿失败")
  return resp.json()
}

export async function fetchAssignableUsers(): Promise<AssignableUser[]> {
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/assignable-users`)
  if (!resp.ok) return []
  const data: unknown = await resp.json()
  return Array.isArray(data) ? (data as AssignableUser[]) : []
}

export async function fetchProjectMembers(projectId: string | number): Promise<ProjectMember[]> {
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/projects/${projectId}/members`)
  if (!resp.ok) return []
  const data: unknown = await resp.json()
  return Array.isArray(data) ? (data as ProjectMember[]) : []
}

export async function addProjectMember(projectId: string | number, userId: string): Promise<void> {
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/projects/${projectId}/members`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user_id: userId }),
  })
  if (!resp.ok) throw new Error("添加成员失败")
}

export async function removeProjectMember(projectId: string | number, userId: string): Promise<void> {
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/projects/${projectId}/members/${userId}`, {
    method: "DELETE",
  })
  if (!resp.ok) throw new Error((await responseDetail(resp)) || "移除成员失败")
}

// 这些读取必须走 apiFetchResponse（BladeClient 带 bearer token）。原生 fetch 只靠浏览器
// cookie，token 用户和 cookie 用户不是同一个人时后端按错的 user_id 处理返回 403/404。
export async function fetchAgentConfigs(projectId: string | number): Promise<AgentConfig[]> {
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/projects/${projectId}/agent-configs`)
  if (!resp.ok) return []
  return resp.json()
}

export async function fetchProjectPublishedApps(projectId: string | number): Promise<PublishedApp[]> {
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/projects/${projectId}/published-apps`)
  if (!resp.ok) throw new Error("项目发布状态加载失败")
  const data: { items: PublishedApp[] } = await resp.json()
  return data.items
}
