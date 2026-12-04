// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { expect, it, vi } from "vitest"
import { PhonePickerPanel } from "./PhonePickerPanel"

const phones = vi.hoisted(() => ({
  listAccount: vi.fn(),
  listForSession: vi.fn(),
}))
vi.mock("../../api/client", () => ({ getClient: () => ({ phones }) }))
vi.mock("../../stores/ui-store", () => ({ useUiStore: { getState: vi.fn() } }))

it.each([false, true])("账号是否有手机：%s，会话查询不可用时仍展示账号结果", async (hasPhone) => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)
  phones.listAccount.mockResolvedValue({
    phones: hasPhone ? [{ id: "pixel", label: "Pixel", created_at: "", online: true }] : [],
  })
  phones.listForSession.mockReset().mockRejectedValue(new Error("404"))
  const container = document.createElement("div")
  const root = createRoot(container)
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}>
        <PhonePickerPanel sessionId="shared-chat" />
      </QueryClientProvider>)
    })
    await vi.waitFor(async () => {
      await act(async () => {})
      if (hasPhone) expect(container.textContent).toContain("Pixel")
      else expect(container.textContent).toBe("")
      expect(phones.listForSession).toHaveBeenCalledTimes(hasPhone ? 1 : 0)
    })
    expect(container.textContent).not.toContain("读取手机列表失败")
    if (hasPhone) expect(container.textContent).toContain("暂时无法调整本次对话的手机")
    if (hasPhone) expect(container.querySelector("input")?.disabled).toBe(true)
  } finally {
    await act(async () => root.unmount())
    queryClient.clear()
  }
})
