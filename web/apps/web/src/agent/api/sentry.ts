import { apiFetch } from "./client"

export interface SentrySettings {
  enabled: boolean
  dsn_preview: string
  environment: string
  source: "saved" | "env" | "none"
}

export interface SentryInput {
  dsn?: string
  environment?: string
}

export function getSentrySettings(): Promise<SentrySettings> {
  return apiFetch<SentrySettings>("/api/admin/sentry")
}

export function updateSentrySettings(input: SentryInput): Promise<SentrySettings> {
  return apiFetch<SentrySettings>("/api/admin/sentry", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  })
}
