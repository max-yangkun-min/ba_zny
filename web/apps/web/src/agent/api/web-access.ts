import { apiFetch } from "./client"

export type WebProvider = "exa" | "deepseek"

export interface WebAccessSettings {
  provider: WebProvider
  enabled: boolean
  api_key_preview: string
  base_url: string
  proxy: string
}

export interface WebAccessInput {
  provider?: WebProvider
  api_key?: string
  base_url?: string
  proxy?: string
}

export interface WebAccessTestResult {
  ok: boolean
  detail: string
  result_count: number
}

export function getWebAccessSettings(): Promise<WebAccessSettings> {
  return apiFetch<WebAccessSettings>("/api/admin/web-access")
}

export function updateWebAccessSettings(input: WebAccessInput): Promise<WebAccessSettings> {
  return apiFetch<WebAccessSettings>("/api/admin/web-access", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  })
}

export function testWebAccessSettings(input: WebAccessInput): Promise<WebAccessTestResult> {
  return apiFetch<WebAccessTestResult>("/api/admin/web-access/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  })
}
