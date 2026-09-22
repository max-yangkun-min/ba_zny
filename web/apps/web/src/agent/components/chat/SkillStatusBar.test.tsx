// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

const runtimeFeatures = vi.hoisted(() => ({ asrEnabled: true }))
const skillStats = vi.hoisted(() => ({ installed: 3, remoteConfigured: true, remoteConnected: true }))
const navigate = vi.hoisted(() => vi.fn())

vi.mock("../../stores/runtime-features-store", () => ({
  useRuntimeFeaturesStore: <T,>(selector: (state: { asrEnabled: boolean }) => T) =>
    selector({ asrEnabled: runtimeFeatures.asrEnabled }),
}))

vi.mock("../../hooks/use-skill-stats", () => ({
  useSkillStats: () => ({
    data: {
      installed_skill_count: skillStats.installed,
      loaded_skill_count: 1,
      remote_configured: skillStats.remoteConfigured,
      remote_connected: skillStats.remoteConnected,
    },
    loading: false,
    error: null,
  }),
}))

vi.mock("../../api/skills", () => ({ listSessionSkills: async () => [
  { skill_id: "platform-helper", display_name: "Platform helper", builtin: true },
  { skill_id: "my-skill", display_name: "我的技能", builtin: false },
] }))
vi.mock("../../hooks/use-context-stats", () => ({
  useContextStats: () => ({ data: null, loading: false, error: true }),
}))
vi.mock("../../hooks/use-token-pressure", () => ({ useTokenPressure: () => ({ ratio: 0, level: "normal" }) }))
vi.mock("wouter", () => ({ useLocation: () => ["/", navigate] }))

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { SkillStatusBar } from "./SkillStatusBar"
import { useRenderModeStore } from "../../../stores/render-mode-store"

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  useRenderModeStore.setState({ renderMode: "normal" })
  runtimeFeatures.asrEnabled = true
  navigate.mockClear()
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function render(sessionId = "s1", onOpenSkills?: () => void) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <SkillStatusBar sessionId={sessionId} onOpenSkills={onOpenSkills} />
      </QueryClientProvider>,
    )
  })
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

describe("SkillStatusBar", () => {
  it("「已安装 N 个技能」是一处导航，点击去技能页", async () => {
    const open = vi.fn()
    await render("s1", open)

    const installed = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("已安装 3 个技能"),
    )
    expect(installed).toBeTruthy()
    act(() => installed?.click())
    expect(open).toHaveBeenCalledTimes(1)
  })

  it("「已加载 N 个技能」保持状态语义，点了不导航", async () => {
    const open = vi.fn()
    await render("s1", open)

    const loaded = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("已加载"),
    )
    // 已加载是本次会话真正生效的技能，只有同步按钮，没有导航。
    expect(loaded).toBeUndefined()
    expect(container.textContent).toContain("已加载 1 个技能")
    expect(open).not.toHaveBeenCalled()
  })

  it("宿主没给导航能力时不渲染成链接，只显示文本", async () => {
    await render("s1")
    const installed = Array.from(container.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("已安装 3 个技能"),
    )
    expect(installed).toBeUndefined()
    expect(container.textContent).toContain("已安装 3 个技能")
  })
})

it("普通和精简视角隐藏内置技能及数量，切到开发者视角立即恢复", async () => {
  await render()
  expect(container.textContent).toContain("已加载 1 个技能")
  expect(container.textContent).toContain("我的技能")
  expect(container.textContent).not.toContain("Platform helper")
  act(() => useRenderModeStore.setState({ renderMode: "developer" }))
  expect(container.textContent).toContain("已加载 2 个技能")
  expect(container.textContent).toContain("Platform helper")
  act(() => useRenderModeStore.setState({ renderMode: "lite" }))
  expect(container.textContent).toContain("已加载 1 个技能")
  expect(container.textContent).not.toContain("Platform helper")
})
