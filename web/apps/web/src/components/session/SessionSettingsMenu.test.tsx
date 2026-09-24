// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  patchSession: vi.fn(),
  updateSessionMemory: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock("@/agent", () => ({
  sessionsApi: {
    updateSession: vi.fn(),
    updateSessionMemory: mocks.updateSessionMemory,
    exportSession: vi.fn(),
  },
  useBladeClient: () => ({
    sessions: { updateSessionMemory: mocks.updateSessionMemory },
  }),
  useSessionStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ patchSession: mocks.patchSession }),
}))
vi.mock("@blade-hq/ui/composites/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }))

import type { SessionInfo } from "@/agent"
import { SessionSettingsMenu } from "./SessionSettingsMenu"

let container: HTMLDivElement
let root: Root
let queryClient: QueryClient

const session = {
  id: "session-1",
  intent: "季度复盘",
  memory_enabled: true,
} as SessionInfo

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.clearAllMocks()
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <SessionSettingsMenu session={session} />
      </QueryClientProvider>,
    )
  })
})

afterEach(() => {
  act(() => root.unmount())
  queryClient.clear()
  container.remove()
})

describe("当前会话记忆设置", () => {
  it("在会话设置中切换并保存记忆状态", async () => {
    mocks.updateSessionMemory.mockResolvedValue({ memory_enabled: false })
    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')
    expect(container.textContent).toContain("当前会话使用记忆")
    expect(checkbox?.checked).toBe(true)

    await act(async () => checkbox?.click())

    expect(mocks.updateSessionMemory).toHaveBeenCalledWith("session-1", false)
    expect(mocks.patchSession).toHaveBeenCalledWith("session-1", { memory_enabled: false })
    expect(checkbox?.checked).toBe(false)
  })

  it("保存失败时恢复原状态并提示", async () => {
    mocks.updateSessionMemory.mockRejectedValue(new Error("网络不可用"))
    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')

    await act(async () => checkbox?.click())

    expect(checkbox?.checked).toBe(true)
    expect(mocks.patchSession).not.toHaveBeenCalled()
    expect(mocks.toastError).toHaveBeenCalledWith("保存失败: 网络不可用")
  })
})
