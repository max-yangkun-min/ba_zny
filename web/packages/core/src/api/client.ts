import { useAuthStore } from "../stores/auth-store"

let baseUrl = ""

export function setBaseUrl(nextBaseUrl: string) {
  baseUrl = nextBaseUrl.trim().replace(/\/$/, "")
}

export function configureClient(options: { baseUrl: string }) {
  setBaseUrl(options.baseUrl)
}

export function getBaseUrl(): string {
  return baseUrl
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const token = useAuthStore.getState().token
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...((init?.headers as Record<string, string>) ?? {}),
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  const res = await fetch(`${baseUrl}${path}`, { ...init, headers })
  if (!res.ok) {
    const body = await res.text()
    let detail: string | undefined
    try {
      const errorData = JSON.parse(body)
      detail = errorData.detail
    } catch {
      // Not JSON
    }
    throw new Error(detail || `API ${res.status}: ${body}`)
  }
  return res.json()
}

export async function apiFetchText(path: string, init?: RequestInit): Promise<string> {
  const token = useAuthStore.getState().token
  const headers: Record<string, string> = {
    ...((init?.headers as Record<string, string>) ?? {}),
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  const res = await fetch(`${baseUrl}${path}`, { ...init, headers })
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`API ${res.status}: ${body}`)
  }
  return res.text()
}
