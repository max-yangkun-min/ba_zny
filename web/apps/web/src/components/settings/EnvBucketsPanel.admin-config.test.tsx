// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const envApi = vi.hoisted(() => ({
  getPlatformEnv: vi.fn(() => new Promise(() => {})),
  getPlatformEnvReadonly: vi.fn(() => new Promise(() => {})),
  listEnvBuckets: vi.fn(() => new Promise(() => {})),
  setEnvBucket: vi.fn(),
  setPlatformEnv: vi.fn(),
}))

vi.mock("@/agent", () => ({
  envBucketsApi: envApi,
  skillsApi: { listSkills: vi.fn(() => new Promise(() => {})) },
}))
vi.mock("./EnvBucketEditor", () => ({
  EnvBucketEditor: ({ readonly }: { readonly?: boolean }) => (
    <p>{readonly ? "只读环境变量" : "可编辑环境变量"}</p>
  ),
}))
vi.mock("./SkillCombobox", () => ({ SkillCombobox: () => null }))

import { EnvBucketsPanel, PlatformEnvPanel } from "./EnvBucketsPanel"

let container: HTMLDivElement
let root: Root
let queryClient: QueryClient

function renderPanel(panel: React.ReactNode) {
  act(() => {
    root.render(<QueryClientProvider client={queryClient}>{panel}</QueryClientProvider>)
  })
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.clearAllMocks()
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  queryClient.clear()
  container.remove()
})

describe("环境变量配置归属", () => {
  it("普通设置通过只读接口展示平台默认值", () => {
    renderPanel(<EnvBucketsPanel active />)
    const platformTab = Array.from(container.querySelectorAll('[role="tab"]')).find(
      (tab) => tab.textContent === "平台默认值",
    )
    // Radix 页签在 mousedown 时切换（真实点击先触发 mousedown）
    act(() => {
      platformTab?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }))
    })

    expect(container.textContent).toContain("只读环境变量")
    expect(envApi.getPlatformEnvReadonly).toHaveBeenCalledOnce()
    expect(envApi.getPlatformEnv).not.toHaveBeenCalled()
    expect(envApi.setPlatformEnv).not.toHaveBeenCalled()
  })

  it("管理员页面才加载可编辑的平台环境变量", () => {
    renderPanel(<PlatformEnvPanel active />)

    expect(container.textContent).toContain("可编辑环境变量")
    expect(envApi.getPlatformEnv).toHaveBeenCalledOnce()
    expect(envApi.getPlatformEnvReadonly).not.toHaveBeenCalled()
  })
})
