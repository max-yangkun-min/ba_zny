// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { expect, it, vi } from "vitest"

vi.mock("../../api/client", () => ({
  apiFetch: vi.fn(),
  getClient: () => ({ computers: { listAccount: async () => ({ computers: [
    { id: "remote", label: "远程电脑", online: true, created_at: "2026-10-09", os: "linux" },
    { id: "phone", label: "Pixel", online: true, created_at: "2026-10-09", os: "Android 15" },
  ] }) } }),
}))
import { ComputerPickerPanel } from "./ComputerPickerPanel"

it("enables account computers by default and records explicit exclusions", async () => {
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
        <ComputerPickerPanel sessionId={null} excludedSelection={[]} onExcludedSelectionChange={onChange} onConnectComputer={() => {}} />
      </QueryClientProvider>)
    })
    await vi.waitFor(async () => {
      await act(async () => {})
      expect(container.querySelector("input")).not.toBeNull()
    })
    expect(container.textContent).not.toContain("Pixel")
    expect(onChange).not.toHaveBeenCalled()
    const checkbox = container.querySelector("input") as HTMLInputElement
    expect(checkbox.checked).toBe(true)
    await act(async () => checkbox.click())
    expect(onChange).toHaveBeenCalledWith(["remote"])
  } finally {
    await act(async () => root.unmount())
    queryClient.clear()
    container.remove()
    Reflect.deleteProperty(window, "desktop")
  }
})
