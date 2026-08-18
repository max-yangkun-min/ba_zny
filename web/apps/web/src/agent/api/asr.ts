import { apiFetch } from "./client"

export interface AsrSettings {
  enabled: boolean
  api_key_preview: string
  source: "saved" | "env" | "none"
}

export interface AsrInput {
  api_key?: string
}

export function getAsrSettings(): Promise<AsrSettings> {
  return apiFetch<AsrSettings>("/api/admin/asr")
}

export function updateAsrSettings(input: AsrInput): Promise<AsrSettings> {
  return apiFetch<AsrSettings>("/api/admin/asr", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  })
}
