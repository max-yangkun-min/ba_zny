import type { BladeClient } from "../blade-client"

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
  model?: string | null
}

export interface CreateVibeCodingSessionResult {
  session_id: string
  test_port: number
}

export class VibeCodingResource {
  constructor(private client: BladeClient) {}

  createVibeCodingSession(
    params: CreateVibeCodingSessionParams,
  ): Promise<CreateVibeCodingSessionResult> {
    return this.client.json("POST", "/api/vibe-coding/sessions", params)
  }

  async listVibeCodingSessionInfos(): Promise<VibeCodingSessionInfo[]> {
    const result = await this.client.json<{ items: VibeCodingSessionInfo[] }>(
      "GET",
      "/api/vibe-coding/sessions/status",
    )
    return result.items
  }

  getVibeCodingSessionDebugStatus(sessionId: string): Promise<VibeCodingDebugSessionStatus> {
    return this.client.json("GET", `/api/vibe-coding/sessions/${sessionId}/debug/status`)
  }

  getVibeCodingSessionStatus(sessionId: string): Promise<VibeCodingSessionStatus> {
    return this.client.json("GET", `/api/vibe-coding/sessions/${sessionId}/status`)
  }

  getVibeCodingDeployStatus(sessionId: string): Promise<VibeCodingDeployStatus> {
    return this.client.json("GET", `/api/vibe-coding/sessions/${sessionId}/deploy/status`)
  }

  startVibeCodingService(sessionId: string): Promise<{ ok: boolean; details: string }> {
    return this.client.json("POST", `/api/vibe-coding/sessions/${sessionId}/start`)
  }

  stopVibeCodingService(sessionId: string): Promise<{ ok: boolean; details: string }> {
    return this.client.json("POST", `/api/vibe-coding/sessions/${sessionId}/stop`)
  }

  updateVibeCodingDebugService(sessionId: string): Promise<{ ok: boolean; session_id: string }> {
    return this.client.json("POST", `/api/vibe-coding/sessions/${sessionId}/update_debug_service`)
  }

  deployVibeCodingSession(
    sessionId: string,
    note?: string,
    bump: DeployBumpMode = "patch",
  ): Promise<{ ok: boolean; version: string; deploy_port: number; release_dir: string }> {
    const payload: { note?: string; bump?: DeployBumpMode } = { bump }
    const normalizedNote = note?.trim()
    if (normalizedNote) payload.note = normalizedNote
    return this.client.json("POST", `/api/vibe-coding/sessions/${sessionId}/deploy`, payload)
  }

  async listVibeCodingDeployVersions(sessionId: string): Promise<VibeCodingDeployRecord[]> {
    const result = await this.client.json<{ items: VibeCodingDeployRecord[] }>(
      "GET",
      `/api/vibe-coding/sessions/${sessionId}/deploy/versions`,
    )
    return result.items
  }

  startVibeCodingDeployService(
    sessionId: string,
    version?: string,
  ): Promise<{ ok: boolean; details: string; deploy_version: string; release_dir: string }> {
    const query = version ? `?version=${encodeURIComponent(version)}` : ""
    return this.client.json("POST", `/api/vibe-coding/sessions/${sessionId}/deploy/start${query}`)
  }

  stopVibeCodingDeployService(
    sessionId: string,
    version?: string,
  ): Promise<{ ok: boolean; details: string }> {
    const query = version ? `?version=${encodeURIComponent(version)}` : ""
    return this.client.json("POST", `/api/vibe-coding/sessions/${sessionId}/deploy/stop${query}`)
  }

  deleteVibeCodingDeployVersion(sessionId: string, version: string): Promise<{ ok: boolean }> {
    return this.client.json(
      "DELETE",
      `/api/vibe-coding/sessions/${sessionId}/deploy/versions/${encodeURIComponent(version)}`,
    )
  }

  deleteVibeCodingSession(sessionId: string): Promise<{ ok: boolean }> {
    return this.client.json("DELETE", `/api/vibe-coding/sessions/${sessionId}`)
  }

  probeVibeCodingService(sessionId: string, url: string): Promise<{ reachable: boolean }> {
    return this.client.json(
      "GET",
      `/api/vibe-coding/sessions/${sessionId}/probe?url=${encodeURIComponent(url)}`,
    )
  }

  async exportVibeCodingSession(sessionId: string): Promise<void> {
    const res = await this.client.fetch("GET", `/api/vibe-coding/sessions/${sessionId}/export`)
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

  async importVibeCodingSession(
    file: File,
    name?: string,
    codingTemplate?: string,
  ): Promise<CreateVibeCodingSessionResult> {
    const form = new FormData()
    form.append("file", file)
    if (name) form.append("name", name)
    if (codingTemplate) form.append("coding_template", codingTemplate)
    const res = await this.client.formData("POST", "/api/vibe-coding/sessions/import", form)
    return res.json()
  }
}
