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

vi.mock("../../stores/runtime-features-store", () => ({
  useRuntimeFeaturesStore: <T,>(selector: (state: { asrEnabled: boolean; supportsVision: boolean }) => T) =>
    selector({ asrEnabled: runtimeFeatures.asrEnabled, supportsVision: true }),
}))

vi.mock("../../api/sessions", () => ({
  getSessionTurns: vi.fn(async () => ({ turns: [] })),
  listSessions: vi.fn(async () => ({ items: [] })),
  uploadFiles: vi.fn(async () => ({ uploaded: [], failed: [] })),
  writeFile: vi.fn(async () => undefined),
}))

vi.mock("../../api/client", () => ({
  getAuthedUrl: (path: string) => path,
  getClient: () => ({ options: { baseUrl: "" }, buildAuthedUrl: (path: string) => path }),
}))

vi.mock("../../hooks/use-registry", () => ({ fetchKnowledgeBases: vi.fn(async () => []) }))
vi.mock("../../hooks/use-context-stats", () => ({
  useContextStats: () => ({ data: null, loading: false, error: true }),
}))
vi.mock("../../hooks/use-skill-stats", () => ({
  useSkillStats: () => ({ data: { installed_skill_count: 1, loaded_skill_count: 0, remote_configured: false, remote_connected: false }, loading: false, error: null }),
}))
vi.mock("../../hooks/use-token-pressure", () => ({ useTokenPressure: () => ({ ratio: 0, level: "normal" }) }))
vi.mock("../../api/skills", () => ({ listSessionSkills: async () => [] }))

import { ChatInput } from "./ChatInput"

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
      <QueryClientProvider client={queryClient}>
        <ChatInput
          onSend={() => true}
          onAppend={() => true}
          onStop={() => {}}
          isStreaming={false}
          initialDraft=""
          inputLabel="输入消息"
        />
      </QueryClientProvider>,
    )
  })
}

function micCount() {
  return container.querySelectorAll("svg.lucide-mic, svg.lucide-mic-off").length
}

describe("ChatInput 语音入口", () => {
  it("语音未配置时完全不渲染麦克风：没有图标、没有斜线、也不留空位", () => {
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
