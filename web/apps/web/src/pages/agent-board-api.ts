import { apiFetch, apiFetchText } from "@/agent"

export interface AgentBoardRepoSyncResult {
  state?: "updated" | "dirty" | "failed" | "missing"
  head_sha?: string
  message?: string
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

export function fetchDirEntries(dirPath: string): Promise<AgentBoardDirEntry[]> {
  return apiFetch(`${API}/ls/${encodeURIComponent(dirPath)}`)
}

export function syncProjectRepo(projectId: string): Promise<AgentBoardRepoSyncResult> {
  return apiFetch(`${API}/projects/${projectId}/sync-repo`, { method: "POST" })
}

export function fetchProjectFile(
  projectId: string,
  filePath: string,
): Promise<AgentBoardFileContent> {
  return apiFetch(`${API}/projects/${projectId}/files/${encodeURIComponent(filePath)}`)
}

export function fetchSessionDirEntries(
  sessionId: string,
  dirPath: string,
): Promise<AgentBoardDirEntry[]> {
  return apiFetch(`/api/sessions/${sessionId}/ls/${encodeURIComponent(dirPath)}`)
}

export async function fetchSessionFile(
  sessionId: string,
  filePath: string,
): Promise<AgentBoardFileContent> {
  const name = filePath.split("/").filter(Boolean).at(-1) ?? filePath
  const content = await apiFetchText(
    `/api/sessions/${sessionId}/files/${encodeURIComponent(filePath)}`,
  )
  return { path: filePath, name, content }
}

export async function saveSessionFile(
  sessionId: string,
  filePath: string,
  content: string,
): Promise<void> {
  await apiFetch(`/api/sessions/${sessionId}/files/${encodeURIComponent(filePath)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content }),
  })
}

export interface AgentBoardChangeCommit {
  sha: string
  author_name: string
  author_email: string
  created_at: string
  message: string
}

export interface AgentBoardChange {
  id: number
  task_id: number
  task_title: string
  task_status: string
  assignee_name: string
  branch: string
  base_sha: string
  head_sha: string
  revision: number
  lifecycle: "review" | "merged" | "closed"
  mergeability: "clean" | "conflict" | "unknown"
  merge_requested: boolean
  commits: AgentBoardChangeCommit[]
  delivered_at: string
  created_at: string
  updated_at: string
}

export interface AgentBoardChangeList {
  items: AgentBoardChange[]
  default_branch: string
  main_sha: string
}

export function fetchProjectChanges(projectId: string): Promise<AgentBoardChangeList> {
  return apiFetch(`${API}/projects/${projectId}/changes`)
}

export async function fetchProjectChangeDiff(
  projectId: string,
  taskId: number,
  revision: number,
  headSha: string,
): Promise<string> {
  const data = await apiFetch<{ diff: string }>(
    `${API}/projects/${projectId}/changes/${taskId}/diff?revision=${revision}&head_sha=${encodeURIComponent(headSha)}`,
  )
  return data.diff
}

export function requestProjectChangeMerge(
  projectId: string,
  taskId: number,
  revision: number,
  headSha: string,
): Promise<{ state: "queued" | "delivered" | "merged" }> {
  return apiFetch(`${API}/projects/${projectId}/changes/${taskId}/merge`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ revision, head_sha: headSha }),
  })
}

export function closeProjectChange(
  projectId: string,
  taskId: number,
  revision: number,
  headSha: string,
): Promise<void> {
  return apiFetch(`${API}/projects/${projectId}/changes/${taskId}/close`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ revision, head_sha: headSha }),
  })
}

export function restoreProjectChange(projectId: string, taskId: number): Promise<void> {
  return apiFetch(`${API}/projects/${projectId}/changes/${taskId}/restore`, { method: "POST" })
}
