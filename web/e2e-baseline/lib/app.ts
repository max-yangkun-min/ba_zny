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

/** 会话在侧栏、标题栏里显示的名字。 */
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

/**
 * 挑两个空闲、标题唯一的会话给 S2/S3。每次 S4 都会新建会话，自动挑选的结果会漂移，
 * 需要可比的基线时请用 BASELINE_SESSION_A / BASELINE_SESSION_B 固定下来。
 */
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

/**
 * 侧栏里的会话项：可拖拽的 role=button，里面有 title 等于会话标题的文字。
 * 不用会话项自己的 title 属性——它随状态变（「标题 · 已完成 · 9小时前」或「等待输入」）。
 */
export function sidebarSessionItem(page: Page, session: SessionSummary) {
  const title = sessionDisplayTitle(session).replace(/"/g, '\\"')
  return page
    .locator('[role=button][draggable="true"]')
    .filter({ has: page.locator(`[title="${title}"]`) })
    .first()
}

/**
 * 新账号第一次进来会弹「先让 Blade AI 更懂你」的资料引导（例如刚建的合成账号）。
 * 点「稍后再说」按产品正常途径跳过（服务端记住，之后不再弹），不填任何资料。
 */
export async function dismissProfileOnboarding(page: Page) {
  const later = page.getByRole("button", { name: "稍后再说", exact: true })
  if (await later.isVisible().catch(() => false)) {
    await later.click()
    await later.waitFor({ state: "hidden", timeout: 15_000 })
  }
}

/** 首页 / 聊天页的富文本输入框（tiptap）。 */
export function composer(page: Page) {
  return page.locator(".ProseMirror[contenteditable=true]").first()
}

/**
 * `GET /api/config/public` 的状态码。它异常（例如 503）时前端会每隔几秒重试，
 * 请求基线里会多出一组噪音，所以每次录制都记下来，对比前先确认前后一致。
 */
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
