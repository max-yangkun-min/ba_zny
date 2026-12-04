// @vitest-environment jsdom

import type { BladeClient } from "@blade-hq/agent-client"
import { UserMessageText } from "@blade-hq/agent-react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { BladeClientProvider } from "@/agent/provider"
import { useAuthStore } from "@/agent/stores/auth-store"
import { queryKeys } from "@/lib/query-keys"

vi.hoisted(() => {
  window.matchMedia = () => ({ matches: false, addEventListener: () => {} }) as unknown as MediaQueryList
})

it("uses the current account's sorted skill catalog for message labels", () => {
  const queryClient = new QueryClient()
  const skillId = "org/report"
  queryClient.setQueryData(queryKeys.skills.bladehubCatalogSorted("other", "mix"), {
    skills: [{ id: skillId, display_name: "其他账号的名称" }],
  })
  queryClient.setQueryData(queryKeys.skills.bladehubCatalogSorted("viewer", "newest"), {
    skills: [{ id: skillId, display_name: "项目周报" }],
  })
  const { user } = useAuthStore.getState()
  useAuthStore.setState({ user: { id: "viewer", username: "viewer", avatar_url: null } })
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const container = document.createElement("div")
  const root = createRoot(container)
  try {
    act(() => root.render(
      <QueryClientProvider client={queryClient}>
        <BladeClientProvider client={{} as BladeClient}>
          <UserMessageText text={"请使用 org/report skill 完成任务\n写周报"} renderText={(body) => <p>{body}</p>} />
        </BladeClientProvider>
      </QueryClientProvider>,
    ))
    expect(container.querySelector('[data-skill-id="org/report"]')?.textContent).toBe("项目周报")
    expect(container.querySelector("p")?.textContent).toBe("写周报")
  } finally {
    act(() => root.unmount())
    useAuthStore.setState({ user })
    queryClient.clear()
    vi.unstubAllGlobals()
  }
})
