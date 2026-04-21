import { apiFetch, getBaseUrl } from "./client"
import { useAuthStore } from "../stores/auth-store"

export interface PortMapping {
  host_port: number
  container_port: number
}

export interface VibeCodingSessionInfo {
  session_id: string
  name: string
  coding_template: string
  test_port: number
  deploy_port: number | null
  test_service: string | null
  deploy_service: string | null
  deploy_version: string | null
  max_version: string | null
}

export interface VibeCodingSessionStatus extends VibeCodingSessionInfo {}

export interface VibeCodingDebugSessionStatus {
  session_id: string
  running: boolean
  test_running: boolean
  ports: PortMapping[]
}

export interface VibeCodingDeployStatus {
  deploy_running: boolean
  deploy_version: string | null
  deploy_port: number | null
}

export interface VibeCodingDeployRecord {
  version: string
  release_path: string
  note: string | null
  created_at: string
}

export type DeployBumpMode = "major" | "minor" | "patch"

export interface CreateVibeCodingSessionParams {
  name?: string
  coding_template?: string
}

export interface CreateVibeCodingSessionResult {
  session_id: string
  test_port: number
}

export async function createVibeCodingSession(
  params: CreateVibeCodingSessionParams,
): Promise<CreateVibeCodingSessionResult> {
  return apiFetch("/api/vibe-coding/sessions", {
    method: "POST",
    body: JSON.stringify(params),
  })
}

export async function listVibeCodingSessionInfos(): Promise<VibeCodingSessionInfo[]> {
  const result: { items: VibeCodingSessionInfo[] } = await apiFetch(
    "/api/vibe-coding/sessions/status",
  )
  return result.items
}

export async function listVibeCodingSessionDebugStatuses(): Promise<VibeCodingDebugSessionStatus[]> {
  const result: { items: VibeCodingDebugSessionStatus[] } = await apiFetch(
    "/api/vibe-coding/sessions/debug/status",
  )
  return result.items
}

export async function getVibeCodingSessionDebugStatus(
  sessionId: string,
): Promise<VibeCodingDebugSessionStatus> {
  return apiFetch(`/api/vibe-coding/sessions/${sessionId}/debug/status`)
}

export async function getVibeCodingSessionStatus(
  sessionId: string,
): Promise<VibeCodingSessionStatus> {
  return apiFetch(`/api/vibe-coding/sessions/${sessionId}/status`)
}

export async function getVibeCodingDeployStatus(
  sessionId: string,
): Promise<VibeCodingDeployStatus> {
  return apiFetch(`/api/vibe-coding/sessions/${sessionId}/deploy/status`)
}

export async function startVibeCodingService(
  sessionId: string,
): Promise<{ ok: boolean; details: string }> {
  return apiFetch(`/api/vibe-coding/sessions/${sessionId}/start`, { method: "POST" })
}

export async function stopVibeCodingService(
  sessionId: string,
): Promise<{ ok: boolean; details: string }> {
  return apiFetch(`/api/vibe-coding/sessions/${sessionId}/stop`, { method: "POST" })
}

export async function updateVibeCodingDebugService(
  sessionId: string,
): Promise<{ ok: boolean; session_id: string }> {
  return apiFetch(`/api/vibe-coding/sessions/${sessionId}/update_debug_service`, { method: "POST" })
}

export async function deployVibeCodingSession(
  sessionId: string,
  note?: string,
  bump: DeployBumpMode = "patch",
): Promise<{ ok: boolean; version: string; deploy_port: number; release_dir: string }> {
  const payload: { note?: string; bump?: DeployBumpMode } = { bump }
  const normalizedNote = note?.trim()
  if (normalizedNote) {
    payload.note = normalizedNote
  }
  return apiFetch(`/api/vibe-coding/sessions/${sessionId}/deploy`, {
    method: "POST",
    body: JSON.stringify(payload),
  })
}

export async function listVibeCodingDeployVersions(
  sessionId: string,
): Promise<VibeCodingDeployRecord[]> {
  const result: { items: VibeCodingDeployRecord[] } = await apiFetch(
    `/api/vibe-coding/sessions/${sessionId}/deploy/versions`,
  )
  return result.items
}

export async function startVibeCodingDeployService(
  sessionId: string,
  version?: string,
): Promise<{ ok: boolean; details: string; deploy_version: string; release_dir: string }> {
  const query = version ? `?version=${encodeURIComponent(version)}` : ""
  return apiFetch(
    `/api/vibe-coding/sessions/${sessionId}/deploy/start${query}`,
    { method: "POST" },
  )
}

export async function stopVibeCodingDeployService(
  sessionId: string,
  version?: string,
): Promise<{ ok: boolean; details: string }> {
  const query = version ? `?version=${encodeURIComponent(version)}` : ""
  return apiFetch(
    `/api/vibe-coding/sessions/${sessionId}/deploy/stop${query}`,
    { method: "POST" },
  )
}

export async function deleteVibeCodingDeployVersion(
  sessionId: string,
  version: string,
): Promise<{ ok: boolean }> {
  return apiFetch(
    `/api/vibe-coding/sessions/${sessionId}/deploy/versions/${encodeURIComponent(version)}`,
    { method: "DELETE" },
  )
}

export async function deleteVibeCodingSession(sessionId: string): Promise<{ ok: boolean }> {
  return apiFetch(`/api/vibe-coding/sessions/${sessionId}`, { method: "DELETE" })
}

export async function probeVibeCodingService(sessionId: string, url: string): Promise<{ reachable: boolean }> {
  return apiFetch(`/api/vibe-coding/sessions/${sessionId}/probe?url=${encodeURIComponent(url)}`)
}

export async function exportVibeCodingSession(sessionId: string): Promise<void> {
  const token = useAuthStore.getState().token
  const headers: Record<string, string> = {}
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  const res = await fetch(`${getBaseUrl()}/api/vibe-coding/sessions/${sessionId}/export`, {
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
  const disposition = res.headers.get("Content-Disposition") || ""
  const match = disposition.match(/filename="?(.+?)"?$/i)
  const filename = match?.[1] || `${sessionId}.zip`
  const blob = await res.blob()
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

export async function importVibeCodingSession(
  file: File,
  name?: string,
  codingTemplate?: string,
): Promise<CreateVibeCodingSessionResult> {
  const token = useAuthStore.getState().token
  const headers: Record<string, string> = {}
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  const form = new FormData()
  form.append("file", file)
  if (name) form.append("name", name)
  if (codingTemplate) form.append("coding_template", codingTemplate)
  const res = await fetch(`${getBaseUrl()}/api/vibe-coding/sessions/import`, {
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
