// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { Router, useLocation } from "wouter"
import { memoryLocation } from "wouter/memory-location"
import { normalizePublicConfig } from "@/agent/api/public-config"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { originalProfile } from "@/agent/test/pack-profile-fixture"
import { SkillsPage } from "../studio/skills/SkillsPage"
import { GlobalHeader } from "./GlobalHeader"

const branding = vi.hoisted(() => ({ values: {} as Record<string, string> }))
vi.hoisted(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
  })) as typeof window.matchMedia
})
vi.mock("@/agent/api/client", () => ({ apiFetch: vi.fn(), apiFetchResponse: vi.fn() }))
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
  useQuery: ({ queryKey }: { queryKey: readonly unknown[] }) => ({
    data: queryKey[0] === "public-config" ? normalizePublicConfig(branding) : [],
    isLoading: false,
    isError: false,
  }),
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
  branding.values = {}
  usePackProfileStore.setState({ profile: null })
})
function LocationProbe() {
  const [location] = useLocation()
  return <output>{location}</output>
}

it.each([
  { path: "/studio/skill-editor", base: "", Page: SkillsPage },
  { path: "/sol/skill_editor/sess/example", base: "", Page: GlobalHeader },
  { path: "/ba/studio/skill-editor", base: "/ba", Page: SkillsPage },
  { path: "/ba/sol/skill_editor/sess/example", base: "/ba", Page: GlobalHeader },
])("$path 的顶栏能回到同一部署的主页", ({ path, base, Page }) => {
  branding.values = { product_name: "办公助手" }
  const memory = memoryLocation({ path })
  const container = document.createElement("div")
  const root = createRoot(container)
  roots.push(root)
  act(() => root.render(<Router hook={memory.hook} base={base}><Page /><LocationProbe /></Router>))
  const link = container.querySelector<HTMLAnchorElement>('a[aria-label="返回 办公助手 主页"]')
  expect(link).not.toBeNull()
  expect(link?.title).toBe("返回 办公助手 主页")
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

it.each([
  [{}, undefined, "技能编辑器"],
  [{ skill_editor_title: "技能工坊" }, undefined, "技能工坊"],
  [{ skill_editor_title: "技能工坊" }, { "skills.hero.title": "单位技能中心", "skills.hero.description": "" }, "单位技能中心"],
] as const)("renders the skill editor heading from branding and copy", (values, strings, heading) => {
  branding.values = values
  usePackProfileStore.setState({ profile: { ...originalProfile(), strings } })
  const container = document.createElement("div")
  const root = createRoot(container)
  roots.push(root)
  const { hook } = memoryLocation({ path: "/studio/skill-editor" })
  act(() => root.render(<Router hook={hook}><SkillsPage /></Router>))
  expect(container.querySelector("h1")?.textContent).toBe(heading)
  expect(container.textContent?.includes("查看已有技能编辑记录")).toBe(strings === undefined)
})

it.each(["/chat", "/sol/app-dev/sess/example"])("%s 不增加技能编辑器的主页入口", (path) => {
  const memory = memoryLocation({ path })
  const container = document.createElement("div")
  const root = createRoot(container)
  roots.push(root)
  act(() => root.render(<Router hook={memory.hook}><GlobalHeader /></Router>))
  expect(container.querySelector('a[href="/chat"][aria-label^="返回"]')).toBeNull()
})
