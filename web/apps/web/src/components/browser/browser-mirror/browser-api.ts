import { apiFetch } from "@/agent"

export interface TabInfo {
  id: string
  title: string
  url: string
}

type ApiResult<T> = { data?: T; error?: { message?: string } }

export async function browserApi<T>(
  sessionId: string,
  method: string,
  suffix: string,
  body?: unknown,
): Promise<ApiResult<T>> {
  const path = `/api/sessions/${sessionId}/browser${suffix}`
  const init: RequestInit = { method }
  if (body !== undefined) {
    init.body = JSON.stringify(body)
    init.headers = { "Content-Type": "application/json" }
  }
  return apiFetch<ApiResult<T>>(path, init)
}
