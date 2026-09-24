import { apiFetch } from "@/agent"

export interface TabInfo {
  id: string
  title: string
  url: string
}

type ApiResult<T> = { data?: T; error?: { message?: string } }

// 会话级 REST：走 apiFetch（正确注入 Authorization/cookie，AGENTS.md 要求；
// getAuthedUrl 的 ?token= 只对 WS 有意义）。路径带 sessionId 前缀。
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
