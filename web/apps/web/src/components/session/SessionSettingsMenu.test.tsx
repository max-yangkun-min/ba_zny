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
  compactSession: vi.fn(async () => ({ status: "ok" })),
  useBladeClient: () => ({
    sessions: { updateSessionMemory: mocks.updateSessionMemory },
  }),
  useUiStore: {
    getState: () => ({
      setRightPanelCollapsed: vi.fn(),
      setActiveRightTab: vi.fn(),
    }),
  },
  patchSessionCaches: mocks.patchSession,
}))
vi.mock("@blade-hq/ui/composites/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }))

import type { SessionInfo } from "@/agent"
import { isSessionTrajectoryAwakened, resolveSessionViewMode, useRenderModeStore } from "@/stores/render-mode-store"
import { SessionSettingsMenu } from "./SessionSettingsMenu"
import { SessionTrajectorySwitcher } from "./SessionTrajectorySwitcher"
import { useSessionSurfaceRegistry } from "./session-surface-registry"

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
        <SessionTrajectorySwitcher sessionId={session.id} />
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

  it("收纳会话级低频操作并支持按需唤醒与关闭执行轨迹视图", async () => {
    useRenderModeStore.setState({
      renderMode: "normal",
      urlForcesTrajectory: false,
      awakenedTrajectoryBySession: {},
      activeViewBySession: {},
    })
    expect(container.textContent).toContain("查看执行轨迹")
    expect(container.textContent).toContain("消息脉络")
    expect(container.textContent).toContain("回到之前的某一步")
    expect(container.textContent).toContain("回放这个对话")
    expect(container.textContent).toContain("提取技能")
    expect(container.textContent).toContain("生成应用")
    expect(container.textContent).toContain("整理对话上下文")

    const trajectoryBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("查看执行轨迹"),
    )
    expect(trajectoryBtn).toBeDefined()
    await act(async () => {
      trajectoryBtn?.click()
    })

    expect(isSessionTrajectoryAwakened(useRenderModeStore.getState(), "session-1")).toBe(true)
    expect(resolveSessionViewMode(useRenderModeStore.getState(), "session-1")).toBe("trajectory")
    expect(container.textContent).toContain("关闭轨迹并回到对话")
    expect(container.querySelector('[role="tablist"][aria-label="会话视图切换"]')).not.toBeNull()
    expect(useSessionSurfaceRegistry.getState().headerMenuCountBySession["session-1"]).toBe(1)

    const closeBtn = container.querySelector<HTMLButtonElement>('[aria-label="关闭轨迹视图"]')
    expect(closeBtn).not.toBeNull()
    await act(async () => {
      closeBtn?.click()
    })
    expect(isSessionTrajectoryAwakened(useRenderModeStore.getState(), "session-1")).toBe(false)
    expect(resolveSessionViewMode(useRenderModeStore.getState(), "session-1")).toBe("chat")
    expect(container.querySelector('[role="tablist"][aria-label="会话视图切换"]')).toBeNull()
  })
})
