// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { Router, useLocation } from "wouter"
import { memoryLocation } from "wouter/memory-location"
import { SkillsPage } from "../studio/skills/SkillsPage"
import { GlobalHeader } from "./GlobalHeader"

vi.mock("@/agent", () => {
  const connection = { status: "connected", reconnectAttempt: 0, hasEverConnected: true, lastConnectedAt: null, lastDisconnectedAt: null }
  return {
    apiFetch: vi.fn(), deleteSessionEverywhere: vi.fn(), formatFileSize: vi.fn(),
    registerCreatedSession: vi.fn(), skillDisplayName: vi.fn(),
    patchSessionCaches: vi.fn(), sessionsApi: {},
    useAuthStore: (select: (value: unknown) => unknown) => select({ user: null, logout: vi.fn() }),
    useConnectionStore: Object.assign((select: (value: unknown) => unknown) => select(connection), { getState: () => connection }),
    useRuntimeFeaturesStore: (select: (value: unknown) => unknown) => select({ publicSharingEnabled: false }),
    useSessionDetail: () => null, useSessionMode: () => null,
    useSessionStore: (select: (value: unknown) => unknown) => select({ activeSessionId: null }),
  }
})
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: [], isLoading: false, isError: false }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}))
vi.mock("./HeaderActions", () => ({ HeaderActions: () => null }))
vi.mock("./SessionActionDialogs", () => ({ SessionActionDialogs: () => null }))
vi.mock("./VersionBadge", () => ({ VersionBadge: () => null }))
vi.mock("./BrandLogos", () => ({ BrandLogos: () => null }))
vi.mock("../session/SessionSettingsMenu", () => ({ SessionSettingsMenu: () => null }))
vi.mock("./SessionGroupBreadcrumb", () => ({ SessionGroupBreadcrumb: () => null }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
})
function LocationProbe() {
  const [location] = useLocation()
  return <output>{location}</output>
}

// 落地页与编辑会话有独立顶栏：渲染两处真实消费方，避免只测场景判定而漏掉入口。
it.each([
  { path: "/studio/skill-editor", base: "", Page: SkillsPage },
  { path: "/sol/skill_editor/sess/example", base: "", Page: GlobalHeader },
  { path: "/ba/studio/skill-editor", base: "/ba", Page: SkillsPage },
  { path: "/ba/sol/skill_editor/sess/example", base: "/ba", Page: GlobalHeader },
])("$path 的顶栏能回到同一部署的主页", ({ path, base, Page }) => {
  const memory = memoryLocation({ path })
  const container = document.createElement("div")
  const root = createRoot(container)
  roots.push(root)
  act(() => root.render(<Router hook={memory.hook} base={base}><Page /><LocationProbe /></Router>))
  const link = container.querySelector<HTMLAnchorElement>('a[aria-label="返回 Blade Agent 主页"]')
  expect(link).not.toBeNull()
  expect(link!.getAttribute("href")).toBe(`${base}/chat`)
  for (const origin of ["http://localhost:5927", "http://192.168.130.54:8020", "https://agent.example.com"]) {
    const url = new URL(link!.getAttribute("href")!, origin)
    expect(url.origin).toBe(origin)
    expect(url.pathname).toBe(`${base}/chat`)
    expect(url.search).toBe("")
  }
  act(() => link!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })))
  expect(container.querySelector("output")?.textContent).toBe("/chat")
})

it.each(["/chat", "/sol/app-dev/sess/example"])("%s 不增加技能编辑器的主页入口", (path) => {
  const memory = memoryLocation({ path })
  const container = document.createElement("div")
  const root = createRoot(container)
  roots.push(root)
  act(() => root.render(<Router hook={memory.hook}><GlobalHeader /></Router>))
  expect(container.querySelector('a[aria-label="返回 Blade Agent 主页"]')).toBeNull()
})
