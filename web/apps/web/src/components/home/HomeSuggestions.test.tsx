// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { HomeSuggestions } from "./HomeSuggestions"

const { apiFetch, installStoreSkill } = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  installStoreSkill: vi.fn(async () => ({ ok: true })),
}))
vi.mock("@/agent/api/client", () => ({ apiFetch }))
vi.mock("@/agent/api/skills", () => ({
  listStoreSkills: async () => ({
    ok: true, total: 2, skills: [
      { id: "org/featured", name: "精选", is_installed: false },
      { id: "org/personal", name: "个人", is_installed: false },
    ],
  }),
  listInstalledRegistrySkills: async () => [],
  installStoreSkill,
}))
vi.mock("@/agent/stores/auth-store", () => {
  const state = { user: { id: "member" } }
  return { useAuthStore: Object.assign((select: (value: typeof state) => unknown) => select(state), {
    getState: () => state,
  }) }
})
vi.mock("@/agent/stores/pack-profile-store", () => {
  const state = { profile: { hidden: [], home: { content: "skills", featured_skills: ["org/featured"] } } }
  return { usePackProfileStore: (select: (value: typeof state) => unknown) => select(state) }
})

it.each([
  [null, "精选", "org/featured"],
  [["org/personal"], "个人", "org/personal"],
])("installs a visible shortcut before using it (personal: %j)", async (personal, name, id) => {
  apiFetch.mockResolvedValue({ personal })
  installStoreSkill.mockClear()
  const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const previous = environment.IS_REACT_ACT_ENVIRONMENT
  environment.IS_REACT_ACT_ENVIRONMENT = true
  const container = document.createElement("div")
  const root = createRoot(container)
  const client = new QueryClient()
  const onSelectSkill = vi.fn()

  try {
    await act(async () => {
      root.render(<QueryClientProvider client={client}><HomeSuggestions scenarios={null}
        onSelectSkill={onSelectSkill} onUseCase={vi.fn()} onPreviewCase={vi.fn()} /></QueryClientProvider>)
    })
    await vi.waitFor(async () => {
      await act(async () => {})
      expect(container.textContent).toContain(`${name} · 安装并使用`)
    })
    const card = [...container.querySelectorAll("button")].find((button) => button.textContent?.startsWith(name))
    expect(card?.disabled).toBe(false)
    await act(async () => card?.click())
    await vi.waitFor(() => {
      expect(installStoreSkill).toHaveBeenCalledWith(id)
      expect(onSelectSkill).toHaveBeenCalledWith(expect.objectContaining({ id, installed: true }))
    })
  } finally {
    await act(async () => root.unmount())
    client.clear()
    environment.IS_REACT_ACT_ENVIRONMENT = previous
  }
})
