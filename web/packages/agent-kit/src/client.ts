export type ClientAuthConfig = {
  getAccessToken: () => string | null
  getSocketToken?: () => string | null
}

let baseUrl = ""
let clientAuth: ClientAuthConfig | null = null

export function setBaseUrl(nextBaseUrl: string) {
  baseUrl = nextBaseUrl.trim().replace(/\/$/, "")
}

export function configureClient(options: { baseUrl: string; auth?: ClientAuthConfig }) {
  setBaseUrl(options.baseUrl)
  clientAuth = options.auth ?? null
}

export function getBaseUrl(): string {
  return baseUrl
}

export function getAccessToken(): string | null {
  return clientAuth?.getAccessToken() ?? null
}

export function getSocketToken(): string | null {
  if (clientAuth?.getSocketToken) {
    return clientAuth.getSocketToken()
  }
  return clientAuth?.getAccessToken() ?? null
}

export function getAuthedUrl(path: string): string {
  const token = getAccessToken()
  const url = `${baseUrl}${path}`
  return token ? `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}` : url
}

function buildHeaders(init: RequestInit | undefined, json: boolean): Record<string, string> {
  const token = getAccessToken()
  const headers: Record<string, string> = {
    ...((init?.headers as Record<string, string>) ?? {}),
  }
  if (json && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json"
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  return headers
}

async function readError(res: Response): Promise<Error> {
  const body = await res.text()
  try {
    const errorData = JSON.parse(body) as { detail?: unknown }
    if (typeof errorData.detail === "string") {
      return new Error(errorData.detail)
    }
  } catch {
    // Keep the raw body below when the response is not JSON.
  }
  return new Error(`API ${res.status}: ${body}`)
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    credentials: init?.credentials ?? "include",
    headers: buildHeaders(init, true),
  })
  if (!res.ok) {
    throw await readError(res)
  }
  return res.json()
}

export async function apiFetchText(path: string, init?: RequestInit): Promise<string> {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    credentials: init?.credentials ?? "include",
    headers: buildHeaders(init, false),
  })
  if (!res.ok) {
    throw await readError(res)
  }
  return res.text()
}
