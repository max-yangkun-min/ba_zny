import type { BackgroundTask } from "../schemas/background"
import type { TurnProjection } from "../schemas/projection"
import type { SessionDetail, SessionInfo, TemplateId } from "../schemas/session"
import type { Task } from "../schemas/task"
import { apiFetch, getAuthedUrl, getBaseUrl } from "./client"
import { useAuthStore } from "../stores/auth-store"

export interface CreateSessionRequest {
  intent?: string
  template_id?: TemplateId
  solution_id?: string
  biz_role_id?: string | null
  primary_skill_id?: string | null
  model?: string | null
  software_factory_id?: number | null
  memory_enabled?: boolean | null
}

export interface CheckpointNode {
  id: string
  parent_id: string | null
  content_preview: string
  content: string
  timestamp: string
}

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: string } }

export interface HistoryNode {
  id: string
  parent_id: string | null
  kind: string
  role: string
  timestamp: string
  preview: string
  content: string | ContentPart[]
  tool_calls: Array<{
    id?: string
    type?: string
    function?: { name?: string; arguments?: string }
  }> | null
  usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null
  total_tokens: number
  token_diff: number
  is_deprecated: boolean
  loop_name: string
}

export interface SessionHistory {
  nodes: HistoryNode[]
  active_branch: string | null
  branches: string[]
  system_prompt_tokens?: number | null
  tools_tokens?: number | null
  tokenizer_model?: string | null
}

export interface TokenizeResult {
  model: string
  prompt_tokens: number
  prompt: string
}

export interface PaginatedSessionsResult {
  items: SessionInfo[]
  total: number
  limit: number
  offset: number
  /** 仅在带 `q` 搜索时可能出现：true 表示后端为控制开销跳过了部分历史扫描候选。 */
  content_match_truncated?: boolean
}

interface ListSessionsPageParams {
  limit: number
  offset: number
  template_id_prefix?: string
  q?: string
}

async function fetchSessionsPage({
  limit,
  offset,
  template_id_prefix,
  q,
}: ListSessionsPageParams): Promise<PaginatedSessionsResult> {
  const searchParams = new URLSearchParams()
  searchParams.set("limit", String(limit))
  searchParams.set("offset", String(offset))
  if (template_id_prefix) {
    searchParams.set("template_id_prefix", template_id_prefix)
  }
  const trimmedQuery = q?.trim()
  if (trimmedQuery) {
    searchParams.set("q", trimmedQuery)
  }
  return apiFetch(`/api/sessions?${searchParams.toString()}`)
}

export async function listSessions(template_id_prefix?: string): Promise<SessionInfo[]> {
  const pageSize = 100
  const sessions: SessionInfo[] = []
  let offset = 0

  while (true) {
    const page = await fetchSessionsPage({ limit: pageSize, offset, template_id_prefix })
    sessions.push(...page.items)

    if (sessions.length >= page.total || page.items.length === 0) {
      return sessions
    }

    offset += page.items.length
  }
}

export async function listSessionsPaginated(params: {
  limit: number
  offset: number
  template_id_prefix?: string
  q?: string
}): Promise<PaginatedSessionsResult> {
  return fetchSessionsPage(params)
}

export interface SkillDevSession {
  session: SessionInfo
  skill_id: string
  display_name: string
  skill_description: string
}

export async function listSessionsWithSkillData(): Promise<SkillDevSession[]> {
  return apiFetch("/api/sessions/with-skill-data")
}

export async function createSession(
  intent?: string,
  template_id?: TemplateId,
  primary_skill_id?: string | null,
): Promise<{ session_id: string }> {
  return createSessionWithRequest({ intent, template_id, primary_skill_id })
}

export async function createSessionWithRequest(
  request: CreateSessionRequest,
): Promise<{ session_id: string }> {
  return apiFetch("/api/sessions", {
    method: "POST",
    body: JSON.stringify(toCreateSessionPayload(request)),
  })
}

function toCreateSessionPayload(request: CreateSessionRequest) {
  return {
    intent: request.intent ?? "",
    template_id: request.template_id,
    solution_id: request.solution_id,
    biz_role_id: request.biz_role_id ?? null,
    model: request.model ?? null,
    memory_enabled: request.memory_enabled ?? null,
    // primary_skill_id undefined/null 都让后端当成"未绑定"处理
    primary_skill_id: request.primary_skill_id ?? null,
    software_factory_id: request.software_factory_id ?? null,
  }
}

export async function getSession(
  sessionId: string,
  init?: RequestInit,
): Promise<SessionDetail> {
  return apiFetch(`/api/sessions/${sessionId}`, init)
}

export async function updateSession(
  sessionId: string,
  payload: { intent?: string },
): Promise<SessionDetail> {
  return apiFetch(`/api/sessions/${sessionId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  })
}

export async function pinSession(
  sessionId: string,
  pinned: boolean,
): Promise<SessionInfo> {
  return apiFetch(`/api/sessions/${sessionId}/pin`, {
    method: "PATCH",
    body: JSON.stringify({ pinned }),
  })
}

export async function startReplaySession(
  sourceSessionId: string,
  speed: 1 | 2 | 5 = 5,
): Promise<{ session_id: string }> {
  return apiFetch(`/api/sessions/${sourceSessionId}/replay`, {
    method: "POST",
    body: JSON.stringify({ speed }),
  })
}

export async function updateReplaySession(
  sessionId: string,
  payload: { speed?: 1 | 2 | 5; status?: "autonomous" },
): Promise<{ replay_state: SessionInfo["replay_state"] }> {
  return apiFetch(`/api/sessions/${sessionId}/replay`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  })
}

export async function updateSharing(
  sessionId: string,
  shared: boolean,
): Promise<{ shared: boolean }> {
  return apiFetch(`/api/sessions/${sessionId}/sharing`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ shared }),
  })
}

export async function updateSessionMemory(
  sessionId: string,
  memoryEnabled: boolean,
): Promise<{ memory_enabled: boolean }> {
  return apiFetch(`/api/sessions/${sessionId}/memory`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ memory_enabled: memoryEnabled }),
  })
}

export interface ShareLinkResult {
  token: string
  url: string
  expires_at: string | null
}

export async function createShare(sessionId: string): Promise<ShareLinkResult> {
  return apiFetch(`/api/sessions/${sessionId}/share`, {
    method: "POST",
    body: JSON.stringify({}),
  })
}

export async function revokeShare(
  sessionId: string,
  token: string,
): Promise<{ revoked: boolean }> {
  return apiFetch(
    `/api/sessions/${sessionId}/share/${encodeURIComponent(token)}`,
    { method: "DELETE" },
  )
}

export async function getSharedSession(token: string): Promise<TurnProjection[]> {
  const res = await fetch(
    `${getBaseUrl()}/api/share/${encodeURIComponent(token)}`,
    {
      credentials: "omit",
      headers: { Accept: "application/json" },
    },
  )
  if (!res.ok) {
    const body = await res.text()
    let detail: string | undefined
    try {
      const errorData = JSON.parse(body) as { detail?: string }
      detail = errorData.detail
    } catch {
      // Not JSON
    }
    throw new Error(detail || `API ${res.status}: ${body}`)
  }
  return res.json()
}

export async function getSessionTasks(sessionId: string): Promise<Task[]> {
  return apiFetch(`/api/sessions/${sessionId}/tasks`)
}

export async function getSessionTurns(sessionId: string): Promise<TurnProjection[]> {
  return apiFetch(`/api/sessions/${sessionId}/messages`)
}

export interface SessionContextStats {
  tokens_used: number
  context_window: number
  compaction_ratio: number
}

export async function getSessionContextStats(
  sessionId: string,
  init?: RequestInit,
): Promise<SessionContextStats> {
  return apiFetch(`/api/sessions/${sessionId}/context-stats`, init)
}

export async function getSessionHistory(
  sessionId: string,
  init?: RequestInit,
): Promise<SessionHistory> {
  return apiFetch(`/api/sessions/${sessionId}/history`, init)
}

export async function tokenizePrompt(
  prompt: string,
  model?: string,
): Promise<TokenizeResult> {
  return apiFetch("/api/sessions/tokenize/prompt", {
    method: "POST",
    body: JSON.stringify({ prompt, model }),
  })
}

export async function tokenizeMessages(
  messages: Array<Record<string, unknown>>,
  options?: {
    model?: string
    add_generation_prompt?: boolean
    enable_thinking?: boolean | null
    tools?: Array<Record<string, unknown>>
  },
): Promise<TokenizeResult> {
  return apiFetch("/api/sessions/tokenize/messages", {
    method: "POST",
    body: JSON.stringify({
      messages,
      model: options?.model,
      add_generation_prompt: options?.add_generation_prompt ?? true,
      enable_thinking: options?.enable_thinking ?? null,
      tools: options?.tools ?? null,
    }),
  })
}

export async function getSessionCheckpoints(
  sessionId: string,
  init?: RequestInit,
): Promise<{ nodes: CheckpointNode[]; leaf_id: string | null }> {
  return apiFetch(`/api/sessions/${sessionId}/checkpoints`, init)
}

export async function checkoutSession(
  sessionId: string,
  checkpointId: string,
  position: "before" | "turn_end",
): Promise<{ id: string; content: string; position: string }> {
  return apiFetch(`/api/sessions/${sessionId}/checkout`, {
    method: "POST",
    body: JSON.stringify({ checkpoint_id: checkpointId, position }),
  })
}

export async function rewindSession(
  sessionId: string,
  checkpointId: string,
): Promise<{ id: string; content: string }> {
  const result = await checkoutSession(sessionId, checkpointId, "before")
  return { id: result.id, content: result.content }
}

export async function switchBranch(
  sessionId: string,
  checkpointId: string,
): Promise<{ id: string; leaf_id: string }> {
  return apiFetch(`/api/sessions/${sessionId}/switch-branch`, {
    method: "POST",
    body: JSON.stringify({ checkpoint_id: checkpointId }),
  })
}

export async function deleteSession(sessionId: string): Promise<{ deleted: boolean }> {
  return apiFetch(`/api/sessions/${sessionId}`, { method: "DELETE" })
}

export async function listBackgroundTasks(
  sessionId: string,
  init?: RequestInit,
): Promise<BackgroundTask[]> {
  return apiFetch(`/api/sessions/${sessionId}/background-tasks`, init)
}

export async function getBackgroundTask(
  sessionId: string,
  taskId: string,
  tail = 100,
  init?: RequestInit,
): Promise<BackgroundTask> {
  return apiFetch(`/api/sessions/${sessionId}/background-tasks/${taskId}?tail=${tail}`, init)
}

export async function stopBackgroundTask(
  sessionId: string,
  taskId: string,
): Promise<{ message: string; task?: BackgroundTask | null }> {
  return apiFetch(`/api/sessions/${sessionId}/background-tasks/${taskId}/stop`, {
    method: "POST",
  })
}

export interface FileEntry {
  name: string
  path: string
  is_dir: boolean
  created_at: number
  tags?: string[]
}

export async function listDir(sessionId: string, dirPath: string): Promise<FileEntry[]> {
  return apiFetch(`/api/sessions/${sessionId}/ls/${encodeURIComponent(dirPath)}`)
}

export type UploadFileEntry = File | { file: File; name: string }

export async function uploadFiles(
  sessionId: string,
  dirPath: string,
  files: FileList | File[] | UploadFileEntry[],
): Promise<{ uploaded: string[]; failed: string[] }> {
  const formData = new FormData()
  const entries = Array.from(files).map((f) =>
    f instanceof File ? { file: f, name: f.name } : (f as { file: File; name: string }),
  )
  for (const entry of entries) {
    formData.append("files", entry.file, entry.name)
  }
  if (entries.some((e) => Boolean(e.file.webkitRelativePath))) {
    formData.append(
      "paths",
      JSON.stringify(entries.map((e) => e.file.webkitRelativePath || e.name)),
    )
  }

  const token = useAuthStore.getState().token
  const headers: Record<string, string> = {}
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }

  const response = await fetch(
    `${getBaseUrl()}/api/sessions/${sessionId}/upload/${encodeURIComponent(dirPath)}`,
    {
      method: "POST",
      credentials: "include",
      headers,
      body: formData,
    },
  )

  // 413 means some files exceeded size limit but others may have succeeded
  if (response.status === 413) {
    return response.json()
  }

  if (!response.ok) {
    const errorText = await response.text()
    let detail: string | undefined
    try {
      const errorData = JSON.parse(errorText)
      detail = errorData.detail
    } catch {
      // Not JSON
    }
    throw new Error(detail || errorText)
  }

  return response.json()
}

export async function deleteFile(sessionId: string, filePath: string): Promise<void> {
  await apiFetch(`/api/sessions/${sessionId}/files/${encodeURIComponent(filePath)}`, {
    method: "DELETE",
  })
}

export async function writeFile(
  sessionId: string,
  filePath: string,
  content: string,
): Promise<{ success: boolean }> {
  return apiFetch(`/api/sessions/${sessionId}/files/${encodeURIComponent(filePath)}`, {
    method: "PUT",
    body: JSON.stringify({ content }),
  })
}

export async function renameFile(
  sessionId: string,
  filePath: string,
  newName: string,
): Promise<{ path: string }> {
  return apiFetch(`/api/sessions/${sessionId}/files/${encodeURIComponent(filePath)}/rename`, {
    method: "POST",
    body: JSON.stringify({ new_name: newName }),
  })
}

export async function copyFile(sessionId: string, filePath: string): Promise<{ path: string }> {
  return apiFetch(`/api/sessions/${sessionId}/files/${encodeURIComponent(filePath)}/copy`, {
    method: "POST",
  })
}

export async function shareFile(
  sessionId: string,
  sourcePath: string,
  linkName?: string,
  shareFolder?: string,
): Promise<{ path: string; target: string }> {
  return apiFetch(`/api/sessions/${sessionId}/share-file`, {
    method: "POST",
    body: JSON.stringify({
      source_path: sourcePath,
      link_name: linkName ?? "",
      share_folder: shareFolder ?? "",
    }),
  })
}

export function getDownloadDirUrl(sessionId: string, dirPath: string): string {
  return getAuthedUrl(`/api/sessions/${sessionId}/download-dir/${encodeURIComponent(dirPath)}`)
}

export async function exportSession(sessionId: string): Promise<void> {
  const token = useAuthStore.getState().token
  const headers: Record<string, string> = {}
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  const res = await fetch(`${getBaseUrl()}/api/sessions/${sessionId}/export`, {
    credentials: "include",
    headers,
  })
  if (!res.ok) {
    const body = await res.text()
    let detail: string | undefined
    try {
      detail = JSON.parse(body).detail
    } catch { /* not JSON */ }
    throw new Error(detail || `API ${res.status}: ${body}`)
  }
  const blob = await res.blob()
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = `${sessionId}.zip`
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

export interface ImportPreviewSkill {
  name: string
  description: string
  path: string
}

export interface ImportPreviewScenario {
  scenario?: { name?: string }
  skills?: string[]
  preview_urls?: string[]
  init_script?: string
  generated_at?: string
}

export interface ImportPreview {
  user_messages: string[]
  turn_count: number
  skills: ImportPreviewSkill[]
  scenario: ImportPreviewScenario | null
}

export async function previewImport(file: File): Promise<ImportPreview> {
  const token = useAuthStore.getState().token
  const headers: Record<string, string> = {}
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  const form = new FormData()
  form.append("file", file)
  const res = await fetch(`${getBaseUrl()}/api/sessions/preview-import`, {
    method: "POST",
    credentials: "include",
    headers,
    body: form,
  })
  if (!res.ok) {
    const body = await res.text()
    let detail: string | undefined
    try {
      detail = JSON.parse(body).detail
    } catch { /* not JSON */ }
    throw new Error(detail || `API ${res.status}: ${body}`)
  }
  return res.json()
}

export async function importSession(
  file: File,
  name?: string,
  solutionId?: string | null,
): Promise<{ session_id: string }> {
  const token = useAuthStore.getState().token
  const headers: Record<string, string> = {}
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  const form = new FormData()
  form.append("file", file)
  if (name) form.append("name", name)
  if (solutionId) form.append("solution_id", solutionId)
  const res = await fetch(`${getBaseUrl()}/api/sessions/import`, {
    method: "POST",
    credentials: "include",
    headers,
    body: form,
  })
  if (!res.ok) {
    const body = await res.text()
    let detail: string | undefined
    try {
      detail = JSON.parse(body).detail
    } catch { /* not JSON */ }
    throw new Error(detail || `API ${res.status}: ${body}`)
  }
  return res.json()
}
