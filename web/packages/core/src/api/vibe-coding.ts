import { apiFetch } from "./client"

export interface PortMapping {
  host_port: number
  container_port: number
}

export interface VibeCodingSessionStatus {
  session_id: string
  name: string
  coding_template: string
  test_port: number
  deploy_port: number | null
  test_service: string | null
  deploy_service: string | null
  running: boolean
  test_running: boolean
  deploy_running: boolean
  ports: PortMapping[]
}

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

export async function listVibeCodingSessionsStatus(): Promise<VibeCodingSessionStatus[]> {
  const result: { items: VibeCodingSessionStatus[] } = await apiFetch(
    "/api/vibe-coding/sessions/status",
  )
  return result.items
}

export async function getVibeCodingSessionStatus(
  sessionId: string,
): Promise<VibeCodingSessionStatus> {
  return apiFetch(`/api/vibe-coding/sessions/${sessionId}/status`)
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

export async function deleteVibeCodingSession(sessionId: string): Promise<{ ok: boolean }> {
  return apiFetch(`/api/vibe-coding/sessions/${sessionId}`, { method: "DELETE" })
}

export async function probeVibeCodingService(sessionId: string): Promise<{ reachable: boolean }> {
  return apiFetch(`/api/vibe-coding/sessions/${sessionId}/probe`)
}
