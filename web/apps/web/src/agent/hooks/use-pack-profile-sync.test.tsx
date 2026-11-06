// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { create } from "zustand"
import { originalProfile } from "../test/pack-profile-fixture"
import { useRuntimeFeaturesStore } from "../stores/runtime-features-store"
import { usePackProfileStore } from "../stores/pack-profile-store"

const fixtures = vi.hoisted(() => ({ get: vi.fn(), onChanged: vi.fn(), off: vi.fn() }))
vi.mock("../api/client", () => ({ getClient: () => ({ profile: fixtures }) }))
vi.mock("../stores/auth-store", () => ({ useAuthStore: create(() => ({ user: null as null | { id: string } })) }))
vi.mock("../stores/ui-store", () => ({ useUiStore: { getState: () => ({ rightPanelUnreadTabs: ["browser"] }), setState: vi.fn() } }))
const { useAuthStore } = await import("../stores/auth-store")
const { usePackProfileSync } = await import("./use-pack-profile-sync")
let container: HTMLDivElement
let root: Root
let refresh: () => void
function Harness({ ready = true }: { ready?: boolean }) { usePackProfileSync(ready); return null }
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement("div")
  root = createRoot(container)
  usePackProfileStore.setState({ profile: null, error: null })
  useAuthStore.setState({ user: { id: "alice", username: "a", avatar_url: null } })
  fixtures.get.mockReset()
  fixtures.off.mockReset()
  fixtures.onChanged.mockImplementation((fn: () => void) => { refresh = fn; return fixtures.off })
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
  await act(async () => refresh())
  expect(usePackProfileStore.getState().profile?.version).toBe("clean")
  expect(usePackProfileStore.getState().profile?.regions.right.some((c) => c.id === "right.browser")).toBe(false)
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
  await act(async () => useRuntimeFeaturesStore.setState({ navTabs: [{ id: "apps" }] }))
  expect(fixtures.get).toHaveBeenCalledTimes(2)
  expect(usePackProfileStore.getState().profile?.version).toBe("original-test")
  await act(async () => resolve({ ...originalProfile(), version: "configured" }))
  expect(usePackProfileStore.getState().profile?.version).toBe("configured")
})
