// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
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

const runtimeFeatures = vi.hoisted(() => ({ asrEnabled: true }))

vi.mock("@/agent", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@/agent")
  return {
    ...actual,
    useRuntimeFeaturesStore: <T,>(selector: (state: { asrEnabled: boolean }) => T) =>
      selector({ asrEnabled: runtimeFeatures.asrEnabled }),
    useGlobalSkillStats: () => ({
      data: { installed_skill_count: 2, remote_configured: false, remote_connected: false },
      loading: false,
      error: null,
    }),
    useKnowledgeBases: () => ({ data: [], loading: false, error: null }),
    fetchKnowledgeBases: vi.fn(async () => []),
    getUserHomeSuggestionItems: vi.fn(async () => []),
    getSlashSuggestions: vi.fn(async () => []),
    useInputHistory: () => ({
      addEntry: vi.fn(),
      navigateUp: vi.fn(() => null),
      navigateDown: vi.fn(() => null),
      isNavigating: false,
    }),
    useModelConfig: () => ({ data: null, loading: false }),
    usePreferredModel: () => [null, vi.fn()],
    useReasoningLevelPreference: () => [null, vi.fn()],
    useResolvedModel: () => ({
      model: null,
      isLoading: false,
      hasAvailableModel: true,
      thinkingAvailable: false,
      reasoningLevels: [],
      defaultReasoningLevel: "",
      modelAvailabilityMessage: "",
    }),
  }
})

vi.mock("wouter", () => ({
  useLocation: () => ["/", vi.fn()],
  useSearch: () => "",
}))

import { bootstrapBladeClient } from "../../agent/bootstrap"
import { BladeClientProvider } from "../../agent/provider"
import { HomeInput } from "./HomeInput"

// HomeInput 里的连接器入口、语音要取客户端，先完成第一方装配。
bootstrapBladeClient({ baseUrl: "http://localhost" })

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  runtimeFeatures.asrEnabled = true
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function renderInput() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  act(() => {
    root.render(
      <BladeClientProvider>
        <QueryClientProvider client={queryClient}>
          <HomeInput onSend={() => undefined} value="" onValueChange={() => {}} />
        </QueryClientProvider>
      </BladeClientProvider>,
    )
  })
}

function micCount() {
  return container.querySelectorAll("svg.lucide-mic, svg.lucide-mic-off").length
}

describe("HomeInput 语音入口", () => {
  it("语音未配置时完全不渲染麦克风，也不弹「未开启」提示", () => {
    runtimeFeatures.asrEnabled = false
    renderInput()

    expect(micCount()).toBe(0)
    expect(container.querySelector('[aria-label*="语音"]')).toBeNull()
    expect(container.querySelector('[title*="语音"]')).toBeNull()
  })

  it("语音已配置时显示麦克风入口", () => {
    runtimeFeatures.asrEnabled = true
    renderInput()

    expect(micCount()).toBe(1)
    expect(container.querySelector('[aria-label="开始语音输入"]')).toBeTruthy()
  })
})
