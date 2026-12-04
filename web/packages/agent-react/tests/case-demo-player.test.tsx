import { act, fireEvent, render, screen } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { CaseDemoPlayer } from "../src"

it("plays and replays a recording without a client or network requests", () => {
  const network = vi.fn()
  vi.stubGlobal("fetch", network)
  vi.useFakeTimers()
  try {
    const { unmount } = render(<CaseDemoPlayer events={[
      { role: "user", content: "整理报销单" },
      { role: "assistant", content: "", step: "读取表格" },
      { role: "assistant", content: "整理完成" },
    ]} />)
    expect(screen.getByText("整理报销单")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "暂停" }))
    act(() => vi.advanceTimersByTime(1000))
    expect(screen.queryByText("读取表格")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "继续" }))
    act(() => vi.advanceTimersByTime(500))
    expect(screen.getByText("读取表格")).toBeTruthy()
    act(() => vi.advanceTimersByTime(500))
    expect(screen.getByText("整理完成")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "重播" }))
    expect(screen.queryByText("整理完成")).toBeNull()
    unmount()
    expect(vi.getTimerCount()).toBe(0)
    expect(network).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
