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

vi.mock("../../agent/stores/runtime-features-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../agent/stores/runtime-features-store")>(),
  useRuntimeFeaturesStore: Object.assign(
    <T,>(selector: (state: { asrEnabled: boolean }) => T) => selector(runtimeFeatures),
    { getState: () => ({ setClient: () => {} }) },
  ),
}))

vi.mock("wouter", () => ({
  useLocation: () => ["/", vi.fn()],
  useRouter: () => ({ searchHook: () => "" }),
}))

import { bootstrapBladeClient } from "../../agent/bootstrap"
import { BladeClientProvider } from "../../agent/provider"
import { HomeInput } from "./HomeInput"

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
