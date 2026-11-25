// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { BladeClient } from "@blade-hq/agent-client"
import { originalProfile } from "@/agent/test/pack-profile-fixture"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"

const mocks = vi.hoisted(() => ({ client: null as BladeClient | null, navigate: vi.fn() }))
const context = vi.hoisted(() => ({ sessionId: null as string | null }))
vi.mock("@/components/pack/pack-page-navigation", () => ({ openPackPageTarget: vi.fn() }))
vi.mock("@/components/pack/pack-page-send", () => ({ sendPackSessionMessage: vi.fn() }))
vi.mock("@/agent/stores/session-store", () => ({ getSessionMode: () => "executing", useSessionStore: (select: (state: { activeSessionId: string | null }) => unknown) => select({ activeSessionId: context.sessionId }) }))
vi.mock("@/agent/api/client", () => ({ getClient: () => mocks.client }))
vi.mock("wouter", () => ({ useParams: () => ({ name: "cases", component: "cases.board" }), useLocation: () => ["/pack/cases/cases.board", mocks.navigate] }))
vi.mock("@/agent/stores/auth-store", async () => {
  const { create } = await import("zustand")
  return { useAuthStore: create(() => ({ user: { id: "alice" } })) }
})
import { useAuthStore } from "@/agent/stores/auth-store"
import { PackPage } from "./PackPage"

let root: Root
let queryClient: QueryClient
let container: HTMLDivElement
let fetcher: ReturnType<typeof vi.fn<typeof fetch>>
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  mocks.navigate.mockClear()
  context.sessionId = null
  fetcher = vi.fn(async (url) => String(url).includes("/files/") ? new Response("<h1>案件台</h1>") : Response.json({ items: [{ id: "1234" }] }))
  mocks.client = new BladeClient({ baseUrl: "https://blade.example", token: "alice-token", fetchImpl: fetcher })
  const profile = originalProfile()
  profile.regions.nav.push({ id: "cases.board", pack: "cases", entry: "ui/board.html", title: "案件台", regions: ["nav"], kind: "iframe" })
  profile.agent.collections = [{ pack: "cases", name: "cases", fields: { title: "string" } }]
  usePackProfileStore.setState({ profile })
  useAuthStore.setState({ user: { id: "alice" } as never })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  queryClient = new QueryClient()
})
afterEach(() => { act(() => root.unmount()); container.remove(); queryClient.clear() })
async function renderPage() {
  await act(async () => {
    root.render(<QueryClientProvider client={queryClient}><PackPage /></QueryClientProvider>)
  })
}
async function mount() {
  await renderPage()
  await vi.waitFor(() => expect(container.querySelector("iframe")).toBeTruthy())
}
async function request(source: Window, method: string, params: unknown) {
  await act(async () => window.dispatchEvent(new MessageEvent("message", { source, data: { type: "blade:pack:request", id: "1", method, params } })))
}

it("keeps the iframe opaque, authenticates reads, and revokes the old frame on disable", async () => {
  await mount()
  const frame = container.querySelector("iframe")!
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts")
  expect(frame.srcdoc).toContain("connect-src 'none'")
  const source = frame.contentWindow!
  await request(source, "records.list", { collection: "cases" })
  const call = fetcher.mock.calls.find(([url]) => String(url).includes("/records/"))!
  expect(new Headers(call[1]?.headers).get("Authorization")).toBe("Bearer alice-token")
  await request(source, "records.subscribe", { collection: "cases" })
  expect(mocks.client!.socket().listeners("pack:records_changed")).toHaveLength(1)
  await act(async () => usePackProfileStore.setState({ profile: originalProfile() }))
  expect(mocks.navigate).toHaveBeenCalledWith("/chat", { replace: true })
  expect(container.querySelector("iframe")).toBeNull()
  expect(mocks.client!.socket().listeners("pack:records_changed")).toHaveLength(0)
  const count = fetcher.mock.calls.length
  await request(source, "records.list", { collection: "cases" })
  expect(fetcher).toHaveBeenCalledTimes(count)
})

it("waits for the profile before replacing a missing deep link with the chat home", async () => {
  usePackProfileStore.setState({ profile: null })
  await renderPage()
  expect(mocks.navigate).not.toHaveBeenCalled()
  await act(async () => usePackProfileStore.setState({ profile: originalProfile() }))
  expect(mocks.navigate).toHaveBeenCalledWith("/chat", { replace: true })
  expect(fetcher).not.toHaveBeenCalled()
})

it.each(["link", "action"] as const)("returns home when the same ID is now a %s", async (kind) => {
  const profile = usePackProfileStore.getState().profile!
  profile.regions.nav.find((entry) => entry.id === "cases.board")!.kind = kind
  await renderPage()
  expect(mocks.navigate).toHaveBeenCalledWith("/chat", { replace: true })
  expect(container.querySelector("iframe")).toBeNull()
  expect(fetcher).not.toHaveBeenCalled()
})

it("aborts in-flight reads and ignores their replies after an identity change", async () => {
  await mount()
  const source = container.querySelector("iframe")!.contentWindow!
  const post = vi.spyOn(source, "postMessage")
  let resolve!: (response: Response) => void
  fetcher.mockImplementationOnce(() => new Promise<Response>((done) => { resolve = done }))
  await request(source, "records.list", { collection: "cases" })
  const signal = fetcher.mock.calls.at(-1)![1]?.signal
  await act(async () => useAuthStore.setState({ user: { id: "bob" } as never }))
  expect(signal?.aborted).toBe(true)
  const count = post.mock.calls.length
  await act(async () => resolve(Response.json({ items: [{ id: "private-alice" }] })))
  expect(post).toHaveBeenCalledTimes(count)
})

it("keeps the existing frame subscription across an unchanged profile refresh", async () => {
  await mount()
  const frame = container.querySelector("iframe")!
  const source = frame.contentWindow!
  const post = vi.spyOn(source, "postMessage")
  await request(source, "records.subscribe", { collection: "cases" })
  post.mockClear()
  const profile = structuredClone(usePackProfileStore.getState().profile!)
  await act(async () => usePackProfileStore.setState({ profile }))
  expect(container.querySelector("iframe")).toBe(frame)
  expect(mocks.client!.socket().listeners("pack:records_changed")).toHaveLength(1)
  await act(async () => {
    for (const listener of mocks.client!.socket().listeners("pack:records_changed")) {
      listener({ pack: "cases", collection: "cases" })
    }
  })
  expect(post).toHaveBeenCalledWith({ type: "blade:pack:records_changed", collection: "cases" }, "*")
})


it("sends applied appearance on iframe load and on a mode change", async () => {
  await mount()
  const frame = container.querySelector("iframe")!
  const post = vi.spyOn(frame.contentWindow!, "postMessage")
  await act(async () => frame.dispatchEvent(new Event("load")))
  expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: "blade:pack:theme", styleTheme: "default" }), "*")
  await act(async () => {
    document.documentElement.dataset.styleTheme = "military"
    document.documentElement.dataset.theme = "dark"
  })
  expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: "blade:pack:theme", theme: "dark", styleTheme: "military" }), "*")
  await act(async () => {
    document.documentElement.removeAttribute("data-style-theme")
    document.documentElement.removeAttribute("data-theme")
  })
})

it("checks the active session against the pack and discards a stale membership result", async () => {
  await mount()
  const frame = container.querySelector("iframe")!
  const post = vi.spyOn(frame.contentWindow!, "postMessage")
  await act(async () => frame.dispatchEvent(new Event("load")))
  fetcher.mockResolvedValueOnce(Response.json({ session_id: "own" }))
  context.sessionId = "own"
  await mount()
  expect(post).toHaveBeenCalledWith({ type: "blade:pack:context", session_id: "own" }, "*")

  let finish!: (response: Response) => void
  fetcher.mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve }))
  context.sessionId = "stale"
  await mount()
  const staleSignal = fetcher.mock.calls.at(-1)?.[1]?.signal
  fetcher.mockResolvedValueOnce(Response.json({ detail: "对话不存在" }, { status: 404 }))
  post.mockClear()
  context.sessionId = "ordinary"
  await mount()
  await act(async () => finish(Response.json({ session_id: "stale" })))
  expect(staleSignal?.aborted).toBe(true)
  expect(post.mock.calls).toEqual([[{ type: "blade:pack:context", session_id: null }, "*"]])
  expect(container.querySelector("iframe")).toBe(frame)
})

it("reuses HTML from the same account and package version after remount", async () => {
  await mount()
  const frame = container.querySelector("iframe")
  await act(async () => root.render(null))
  await mount()
  expect(container.querySelector("iframe")).not.toBe(frame)
  expect(container.querySelector("iframe")?.srcdoc).toContain("案件台")
  expect(fetcher.mock.calls.filter(([url]) => String(url).includes("/files/"))).toHaveLength(1)
})
