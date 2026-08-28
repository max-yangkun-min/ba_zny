import { apiFetch } from "./client"

export interface AsrSettings {
  enabled: boolean
  provider: "volcengine" | "qwen"
  api_key_preview: string
  source: "saved" | "none"
  base_url: string
  model: string
  language: string
  api_mode: "audio_transcriptions" | "chat_completions"
  stream: boolean
  resource_id: string
}

export interface AsrInput {
  provider?: "volcengine" | "qwen"
  api_key?: string
  base_url?: string
  model?: string
  language?: string
  api_mode?: "audio_transcriptions" | "chat_completions"
  stream?: boolean
  resource_id?: string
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
