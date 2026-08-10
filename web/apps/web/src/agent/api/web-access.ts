import { apiFetch } from "./client"

export interface WebAccessSettings {
  enabled: boolean
  /** 打码后的密钥，仅用于让管理员确认填过什么；不会回传原文。 */
  api_key_preview: string
  base_url: string
  proxy: string
}

export interface WebAccessInput {
  /** 不传表示保持原值，传空字符串表示清除。 */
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
