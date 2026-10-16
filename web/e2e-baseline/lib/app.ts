import type { APIRequestContext, Page } from "@playwright/test"
import { baseUrl } from "./env"

export interface SessionSummary {
  id: string
  status: string
  intent?: string | null
  title?: string | null
  solution_id?: string | null
  updated_at?: string
}

export function sessionDisplayTitle(session: SessionSummary): string {
  return (session.title || session.intent || "").trim()
}

export async function getJson<T>(api: APIRequestContext, path: string): Promise<T> {
  const response = await api.get(`${baseUrl}${path}`)
  if (!response.ok()) {
    throw new Error(`GET ${path} -> ${response.status()} ${await response.text()}`)
  }
  return (await response.json()) as T
}

export async function listSessions(api: APIRequestContext): Promise<SessionSummary[]> {
  const page = await getJson<{ items: SessionSummary[] }>(api, "/api/sessions?limit=100&offset=0")
  return page.items
}

export async function getSession(api: APIRequestContext, id: string): Promise<SessionSummary> {
  return getJson<SessionSummary>(api, `/api/sessions/${encodeURIComponent(id)}`)
}

export async function pickIdleSessions(
  api: APIRequestContext,
  preferred: [string | undefined, string | undefined],
  exclude: string[] = [],
): Promise<[SessionSummary, SessionSummary]> {
  const sessions = await listSessions(api)
  const resolved = await Promise.all(
    preferred.map((id) => (id ? getSession(api, id) : Promise.resolve(undefined))),
  )
  const titleCount = new Map<string, number>()
  for (const s of sessions) {
    const t = sessionDisplayTitle(s)
    titleCount.set(t, (titleCount.get(t) ?? 0) + 1)
  }
  const candidates = sessions.filter(
    (s) =>
      ["completed", "created", "interrupted"].includes(s.status) &&
      sessionDisplayTitle(s) &&
      titleCount.get(sessionDisplayTitle(s)) === 1 &&
      !exclude.includes(s.id) &&
      !resolved.some((r) => r?.id === s.id),
  )
  const a = resolved[0] ?? candidates.shift()
  const b = resolved[1] ?? candidates.shift()
  if (!a || !b) throw new Error("找不到两个可用的空闲会话，请设置 BASELINE_SESSION_A / BASELINE_SESSION_B")
  return [a, b]
}

export function sidebarSessionItem(page: Page, session: SessionSummary) {
  const title = sessionDisplayTitle(session).replace(/"/g, '\\"')
  return page
    .locator('[role=button][draggable="true"]')
    .filter({ has: page.locator(`[title="${title}"]`) })
    .first()
}

export async function dismissProfileOnboarding(page: Page) {
  const later = page.getByRole("button", { name: "稍后再说", exact: true })
  if (await later.isVisible().catch(() => false)) {
    await later.click()
    await later.waitFor({ state: "hidden", timeout: 15_000 })
  }
}

export function composer(page: Page) {
  return page.locator(".ProseMirror[contenteditable=true]").first()
}

export async function configPublicStatus(api: APIRequestContext): Promise<number | null> {
  try {
    return (await api.get(`${baseUrl}/api/config/public`)).status()
  } catch {
    return null
  }
}

export async function backendVersion(api: APIRequestContext): Promise<string | null> {
  try {
    const data = await getJson<{ version?: string }>(api, "/api/version")
    return data.version ?? null
  } catch {
    return null
  }
}
