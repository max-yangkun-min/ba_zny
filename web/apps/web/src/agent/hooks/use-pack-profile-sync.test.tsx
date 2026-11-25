// @vitest-environment jsdom
import { act } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ProfileChangedPayload } from "@blade-hq/agent-client"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { create } from "zustand"
import { queryKeys } from "@/lib/query-keys"
import { unitWriteInit } from "../api/unit-change"
import { originalProfile } from "../test/pack-profile-fixture"
import { usePackProfileStore } from "../stores/pack-profile-store"

const fixtures = vi.hoisted(() => ({ get: vi.fn(), onChanged: vi.fn(), off: vi.fn() }))
vi.mock("../api/client", () => ({ getClient: () => ({ profile: fixtures }) }))
vi.mock("../stores/auth-store", () => ({ useAuthStore: create(() => ({ user: null as null | { id: string } })) }))
vi.mock("../stores/ui-store", () => ({ useUiStore: { getState: () => ({ rightPanelUnreadTabs: ["browser"] }), setState: vi.fn() } }))
const { useAuthStore } = await import("../stores/auth-store")
const { publicConfigQueryKey } = await import("../api/public-config")
const { usePackProfileSync } = await import("./use-pack-profile-sync")
let container: HTMLDivElement
let root: Root
let refresh: (event?: ProfileChangedPayload) => void
let queryClient: QueryClient
function ProfileSync({ ready }: { ready: boolean }) { usePackProfileSync(ready); return null }
function Harness({ ready = true }: { ready?: boolean }) {
  return <QueryClientProvider client={queryClient}><ProfileSync ready={ready} /></QueryClientProvider>
}
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement("div")
  root = createRoot(container)
  queryClient = new QueryClient()
  usePackProfileStore.setState({ profile: null, error: null })
  useAuthStore.setState({ user: { id: "alice", username: "a", avatar_url: null } })
  fixtures.get.mockReset()
  fixtures.off.mockReset()
  fixtures.onChanged.mockImplementation((fn: typeof refresh) => { refresh = fn; return fixtures.off })
})
afterEach(() => { act(() => root.unmount()); container.remove() })
it("waits for identity, then applies notifications without a page reload", async () => {
  fixtures.get.mockResolvedValue(originalProfile())
  await act(async () => root.render(<Harness ready={false} />))
  expect(fixtures.get).not.toHaveBeenCalled()
  await act(async () => root.render(<Harness />))
  expect(usePackProfileStore.getState().profile?.version).toBe("original-test")
  const next = originalProfile()
  next.version = "clean"
  next.regions.right = next.regions.right.filter((c) => c.id !== "right.browser")
  fixtures.get.mockResolvedValue(next)
  queryClient.setQueryData(publicConfigQueryKey, { values: {}, assets: {} })
  queryClient.setQueryData(["effective-config", "alice"], { values: {}, assets: {} })
  queryClient.setQueryData(queryKeys.admin.unit, { version: "0" })
  queryClient.setQueryData(["account-styles", "alice"], { items: [] })
  await act(async () => refresh({ scope: "unit" }))
  expect(queryClient.getQueryState(publicConfigQueryKey)?.isInvalidated).toBe(false)
  expect(queryClient.getQueryState(["effective-config", "alice"])?.isInvalidated).toBe(false)
  expect(queryClient.getQueryState(["account-styles", "alice"])?.isInvalidated).toBe(true)
  expect(queryClient.getQueryState(queryKeys.admin.unit)?.isInvalidated).toBe(true)
  expect(usePackProfileStore.getState().profile?.version).toBe("clean")
  expect(usePackProfileStore.getState().profile?.regions.right.some((c) => c.id === "right.browser")).toBe(false)
  await act(async () => refresh(undefined))
  expect(fixtures.get).toHaveBeenCalledTimes(3)
  expect(queryClient.getQueryState(publicConfigQueryKey)?.isInvalidated).toBe(false)
  expect(queryClient.getQueryState(["effective-config", "alice"])?.isInvalidated).toBe(false)
})
it("aborts old identity reads and removes its notification listener", async () => {
  let resolve!: (profile: ReturnType<typeof originalProfile>) => void
  fixtures.get.mockImplementationOnce(() => new Promise((done) => { resolve = done }))
  await act(async () => root.render(<Harness />))
  const signal = fixtures.get.mock.calls[0][0].signal as AbortSignal
  fixtures.get.mockResolvedValue({ ...originalProfile(), version: "bob" })
  await act(async () => useAuthStore.setState({ user: { id: "bob", username: "b", avatar_url: null } }))
  expect(signal.aborted).toBe(true)
  expect(fixtures.off).toHaveBeenCalledOnce()
  await act(async () => resolve({ ...originalProfile(), version: "alice" }))
  expect(usePackProfileStore.getState().profile?.version).toBe("bob")
})

it("refreshes the server base after administrator navigation changes without clearing the current profile", async () => {
  fixtures.get.mockResolvedValue(originalProfile())
  await act(async () => root.render(<Harness />))
  let resolve!: (profile: ReturnType<typeof originalProfile>) => void
  fixtures.get.mockImplementationOnce(() => new Promise((done) => { resolve = done }))
  await act(async () => refresh({ scope: "unit" }))
  expect(fixtures.get).toHaveBeenCalledTimes(2)
  expect(usePackProfileStore.getState().profile?.version).toBe("original-test")
  await act(async () => resolve({ ...originalProfile(), version: "configured" }))
  expect(usePackProfileStore.getState().profile?.version).toBe("configured")
})


it("leaves the local admin refresh to the write response while honoring other tabs and reconnects", async () => {
  fixtures.get.mockResolvedValue(originalProfile())
  await act(async () => root.render(<Harness />))
  queryClient.setQueryData(queryKeys.admin.unit, { version: "0" })
  const origin = new Headers(unitWriteInit().headers).get("X-Blade-Unit-Change-Origin")
  expect(origin).toBeTruthy()
  await act(async () => refresh({ scope: "unit", unit_change_origin: origin }))
  expect(queryClient.getQueryState(queryKeys.admin.unit)?.isInvalidated).toBe(false)
  expect(fixtures.get).toHaveBeenCalledTimes(2)
  await act(async () => refresh({ scope: "unit", unit_change_origin: "another-tab" }))
  expect(queryClient.getQueryState(queryKeys.admin.unit)?.isInvalidated).toBe(true)
  queryClient.setQueryData(queryKeys.admin.unit, { version: "0" })
  await act(async () => refresh())
  expect(queryClient.getQueryState(queryKeys.admin.unit)?.isInvalidated).toBe(true)
})
