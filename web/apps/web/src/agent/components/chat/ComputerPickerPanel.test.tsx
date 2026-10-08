// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { expect, it, vi } from "vitest"

vi.mock("../../api/client", () => ({
  apiFetch: vi.fn(),
  getClient: () => ({ computers: { listAccount: async () => ({ computers: [
    { id: "remote", label: "远程电脑", online: true, created_at: "2026-10-09", os: "linux" },
  ] }) } }),
}))
import { ComputerPickerPanel } from "./ComputerPickerPanel"

it("requires an explicit selection even with one online account computer in desktop", async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)
  Reflect.set(window, "desktop", {})
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const onChange = vi.fn()
  try {
    await act(async () => {
      root.render(<QueryClientProvider client={queryClient}>
        <ComputerPickerPanel sessionId={null} pendingSelection={[]} onPendingSelectionChange={onChange} onConnectComputer={() => {}} />
      </QueryClientProvider>)
    })
    await vi.waitFor(async () => {
      await act(async () => {})
      expect(container.querySelector("input")).not.toBeNull()
    })
    expect(onChange).not.toHaveBeenCalled()
    const checkbox = container.querySelector("input") as HTMLInputElement
    expect(checkbox.checked).toBe(false)
    await act(async () => checkbox.click())
    expect(onChange).toHaveBeenCalledWith(["remote"])
  } finally {
    await act(async () => root.unmount())
    queryClient.clear()
    container.remove()
    Reflect.deleteProperty(window, "desktop")
  }
})
