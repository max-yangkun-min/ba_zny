// @vitest-environment jsdom
import { visibleSkillIds } from "@blade-hq/agent-react/internal"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { beforeEach, expect, it, vi } from "vitest"

vi.hoisted(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (media: string) => ({
      matches: false,
      media,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  })
})

import { useRenderModeStore } from "../../stores/render-mode-store"
import { useSkillIdFilter } from "./use-skills"

beforeEach(() => useRenderModeStore.setState({ showBuiltinSkills: false }))

it("已保存的技能引用随系统内置技能偏好过滤显示，保留未知商店引用和原始配置", async () => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const savedIds = ["platform", "my-skill", "hub/skill"]
  const originalIds = [...savedIds]
  const catalog = [{ skill_id: "platform", builtin: true }, { skill_id: "my-skill" }]
  expect(visibleSkillIds(savedIds, undefined, "normal")).toEqual([])
  expect(visibleSkillIds(savedIds, undefined, "developer")).toEqual(savedIds)
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } } })
  client.setQueryData(["skills"], catalog)
  const container = document.createElement("div")
  const root = createRoot(container)
  function SavedSkills() {
    const filter = useSkillIdFilter()
    return createElement("span", null, filter(savedIds).join(","))
  }
  try {
    await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(SavedSkills))))
    expect(container.textContent).toBe("my-skill,hub/skill")
    for (const showBuiltinSkills of [true, false] as const) {
      await act(async () => useRenderModeStore.setState({ showBuiltinSkills }))
      expect(container.textContent).toBe(showBuiltinSkills ? savedIds.join(",") : "my-skill,hub/skill")
      expect(savedIds).toEqual(originalIds)
    }
  } finally {
    await act(async () => root.unmount())
    client.clear()
  }
})
