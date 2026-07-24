import { apiFetch, apiFetchText } from "@/agent"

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

export function fetchProjectDirEntries(
  projectId: string,
  dirPath: string,
): Promise<AgentBoardDirEntry[]> {
  return apiFetch(`${API}/projects/${projectId}/dirs/${encodeURIComponent(dirPath)}`)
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
