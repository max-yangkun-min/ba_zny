import { apiFetch, apiFetchText } from "@blade-hq/agent-kit/react"

export interface AgentBoardRepoSyncResult {
  repo_sync_state?: "ok" | "failed" | "skipped"
  repo_sync_message?: string
}

export interface AgentBoardDirEntry {
  name: string
  path: string
  is_dir: boolean
}

export interface AgentBoardFileContent {
  path: string
  name: string
  content: string
}

const API = "/api/agent-board"

export async function fetchDirEntries(dirPath: string): Promise<AgentBoardDirEntry[]> {
  const resp = await fetch(`${API}/ls/${encodeURIComponent(dirPath)}`)
  if (!resp.ok) throw new Error("Failed to load directory")
  return resp.json()
}

export async function syncProjectRepo(projectId: string): Promise<AgentBoardRepoSyncResult> {
  const resp = await fetch(`${API}/projects/${projectId}/sync-repo`, { method: "POST" })
  if (!resp.ok) {
    const detail = await resp.text().catch(() => "")
    throw new Error(detail || "Failed to sync repository")
  }
  return resp.json()
}

export async function fetchProjectFile(
  projectId: string,
  filePath: string,
): Promise<AgentBoardFileContent> {
  const resp = await fetch(`${API}/projects/${projectId}/files/${encodeURIComponent(filePath)}`)
  if (!resp.ok) throw new Error("Failed to load file")
  return resp.json()
}

export async function fetchSessionDirEntries(sessionId: string, dirPath: string): Promise<AgentBoardDirEntry[]> {
  return apiFetch<AgentBoardDirEntry[]>(`/api/sessions/${sessionId}/ls/${encodeURIComponent(dirPath)}`)
}

export async function fetchSessionFile(sessionId: string, filePath: string): Promise<AgentBoardFileContent> {
  const name = filePath.split("/").filter(Boolean).at(-1) ?? filePath
  const content = await apiFetchText(`/api/sessions/${sessionId}/files/${encodeURIComponent(filePath)}`)
  return { path: filePath, name, content }
}

export async function saveSessionFile(sessionId: string, filePath: string, content: string): Promise<void> {
  await apiFetch(`/api/sessions/${sessionId}/files/${encodeURIComponent(filePath)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content }),
  })
}

export interface AgentBoardPullRequest {
  number: number
  title: string
  state: "open" | "closed" | "merged" | string
  url: string
  author: string
  head_branch: string
  base_branch: string
  mergeable: boolean | null
  created_at: string
  updated_at: string
  merged_at: string
  task_id: number | null
  task_title: string
  task_status: string
  assignee_name: string
}
export interface AgentBoardPullRequestList {
  items: AgentBoardPullRequest[]
  default_branch: string
}


export async function fetchProjectPullRequests(projectId: string): Promise<AgentBoardPullRequestList> {
  const resp = await fetch(`${API}/projects/${projectId}/pull-requests`)
  if (!resp.ok) throw new Error("Failed to load pull requests")
  return resp.json()
}

export async function fetchProjectPullRequestDiff(projectId: string, number: number): Promise<string> {
  const resp = await fetch(`${API}/projects/${projectId}/pull-requests/${number}/diff`)
  if (!resp.ok) throw new Error("Failed to load pull request diff")
  const data: { diff: string } = await resp.json()
  return data.diff
}

export async function mergeProjectPullRequest(projectId: string, number: number): Promise<void> {
  const resp = await fetch(`${API}/projects/${projectId}/pull-requests/${number}/merge`, { method: "POST" })
  if (!resp.ok) {
    const payload = await resp.json().catch(() => null)
    const detail = typeof payload?.detail === "string" ? payload.detail : ""
    throw new Error(detail || "Failed to merge pull request")
  }
}
