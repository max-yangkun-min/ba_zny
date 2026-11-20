// @vitest-environment jsdom

import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { seedOriginalProfile } from "@/agent/test/pack-profile-fixture"
import { useRenderModeStore } from "@/stores/render-mode-store"
import { useNavEntries } from "./nav-tabs"

vi.hoisted(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
  })) as typeof window.matchMedia
})

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function navCount(): number {
  let count = -1
  function Probe() {
    count = useNavEntries().length
    return null
  }
  const container = document.createElement("div")
  const root = createRoot(container)
  act(() => root.render(<Probe />))
  act(() => root.unmount())
  return count
}

const initial = useRenderModeStore.getState()
afterEach(() => useRenderModeStore.setState(initial))

it("keeps a saved pre-style lite mode navigation-free until the user changes style", () => {
  seedOriginalProfile()
  useRenderModeStore.setState({ legacyLite: false, developerView: false, urlRenderMode: null })
  expect(navCount()).toBeGreaterThan(0)

  useRenderModeStore.setState({ legacyLite: true })
  expect(navCount()).toBe(0)

  // Developer view and an explicit URL mode take precedence over the saved mode.
  useRenderModeStore.setState({ legacyLite: true, developerView: true })
  expect(navCount()).toBeGreaterThan(0)
  useRenderModeStore.setState({ legacyLite: true, developerView: false, urlRenderMode: "normal" })
  expect(navCount()).toBeGreaterThan(0)
})
