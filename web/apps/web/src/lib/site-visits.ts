import { getBootstrappedClient } from "@/agent"
import type { SiteVisitsSummary } from "@blade-hq/agent-client/internal"
import { create } from "zustand"

const COUNTED_PAGES: readonly string[] = [
  "/chat",
  "/chat/:sessionId",
  "/chat/groups/:groupId",
  "/sessions",
  "/memories",
  "/history/:sessionId",
  "/projects",
  "/projects/new",
  "/projects/list",
  "/projects/templates",
  "/projects/templates/:owner/:slug",
  "/p/:projectId",
  "/p/:projectId/chat",
  "/p/:projectId/chat/:sessionId",
  "/p/:projectId/files",
  "/p/:projectId/git",
  "/p/:projectId/members",
  "/p/:projectId/my-todos",
  "/p/:projectId/publish",
  "/p/:projectId/tasks",
  "/p/:projectId/tasks/:taskId",
  "/studio/app-dev",
  "/studio/prod_agents",
  "/studio/prod_agents/:agentId",
  "/studio/prod_solution",
  "/studio/prod_solution/:prodSolutionId",
  "/studio/prod_users",
  "/studio/skill-editor",
  "/skills",
  "/app-market",
  "/apps",
  "/sol/:solutionId",
  "/sol/:solutionId/new",
  "/sol/:solutionId/sess/:sessionId",
  "/solutions",
  "/tasks/scheduled/:taskId",
  "/elite-design/:sessionId",
  "/p/:projectId/elite-design/:sessionId",
  "/sol/elite-design/sess/:sessionId",
  "/agent-cli/:daemonId",
  "/agent-cli/:daemonId/:runtimeId",
  "/roam/:daemonId",
  "/admin",
  "/settings/llm-obs",
  "/gis",
  "/gis/:sessionId",
  "/skill_test",
  "/share/:token",
]

function matchesPage(pattern: string, pathname: string): boolean {
  const patternParts = pattern.split("/").filter(Boolean)
  const pathParts = pathname.split("/").filter(Boolean)
  if (patternParts.length !== pathParts.length) {
    return false
  }
  return patternParts.every((part, index) =>
    part.startsWith(":") ? pathParts[index].length > 0 : part === pathParts[index],
  )
}

function matchesAny(patterns: readonly string[], pathname: string): boolean {
  return patterns.some((pattern) => matchesPage(pattern, pathname))
}

export function isCountedPage(pathname: string): boolean {
  return matchesAny(COUNTED_PAGES, pathname)
}

const SITE_VISITS_PAGES: readonly string[] = ["/chat"]

export function showsSiteVisits(pathname: string): boolean {
  return matchesAny(SITE_VISITS_PAGES, pathname)
}

interface SiteVisitsStore {
  summary: SiteVisitsSummary | null
}

export const useSiteVisitsStore = create<SiteVisitsStore>(() => ({ summary: null }))

export function useSiteVisitsSummary(): SiteVisitsSummary | null {
  return useSiteVisitsStore((state) => state.summary)
}

function applySummary(summary: SiteVisitsSummary, current: SiteVisitsSummary | null): void {
  if (current) {
    const next = Date.parse(summary.as_of)
    const previous = Date.parse(current.as_of)
    if (Number.isFinite(next) && Number.isFinite(previous) && next < previous) {
      return
    }
  }
  useSiteVisitsStore.setState({ summary })
}

export async function refreshSiteVisits(): Promise<void> {
  try {
    const summary = await getBootstrappedClient().siteVisits.summary()
    applySummary(summary, useSiteVisitsStore.getState().summary)
  } catch {
  }
}

/**
 * 上一次观察到的 pathname。同一路径的连续通知只算一次访问：React 严格模式会
 * 重放 effect，路由库也可能对同一次导航通知多轮；而 A → B → A 是三次真实访问，
 * 所以只比较"紧邻的上一次"，不对历史路径永久去重。
 */
let lastObservedPath: string | null = null

let pendingPath: string | null = null

let pendingGeneration = 0

let hopPath: string | null = null

const HOP_GRACE_MS = 1000

export function markHopNavigation(pathname: string): void {
  hopPath = pathname
}

function postPageView(): void {
  void getBootstrappedClient()
    .siteVisits.record()
    .then((summary) => {
      applySummary(summary, useSiteVisitsStore.getState().summary)
    })
    .catch(() => {
    })
}

function dropPending(): void {
  pendingGeneration++
  pendingPath = null
  hopPath = null
}

function flushPending(): void {
  pendingGeneration++
  const path = pendingPath
  pendingPath = null
  hopPath = null
  if (path) {
    postPageView()
  }
}

export function reportPageView(pathname: string): void {
  if (lastObservedPath === pathname) {
    return
  }
  const left = pendingPath
  const marked = hopPath
  hopPath = null
  lastObservedPath = pathname
  if (left !== null) {
    if (marked === left) {
      dropPending()
    } else {
      flushPending()
    }
  }
  if (!isCountedPage(pathname)) {
    return
  }
  if (marked === pathname) {
    return
  }
  pendingPath = pathname
  const generation = ++pendingGeneration
  setTimeout(() => {
    if (generation === pendingGeneration) {
      flushPending()
    }
  }, HOP_GRACE_MS)
}
