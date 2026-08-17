import { act, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ConnectionBanner } from "../src/components/ConnectionBanner"

afterEach(() => {
  vi.useRealTimers()
})

describe("ConnectionBanner", () => {
  it("首次连接静默，超时后才从中性提示升级为错误", () => {
    vi.useFakeTimers()
    render(<ConnectionBanner connection="connecting" />)

    expect(screen.queryByText("正在连接…")).toBeNull()
    act(() => vi.advanceTimersByTime(3_000))
    expect(screen.getByText("正在连接…")).toBeTruthy()
    expect(screen.queryByText(/断开/)).toBeNull()

    act(() => vi.advanceTimersByTime(12_000))
    expect(screen.getByText("暂时无法连接")).toBeTruthy()
  })

  it("重新连接在短暂抖动期间不展示错误", () => {
    vi.useFakeTimers()
    const { rerender } = render(<ConnectionBanner connection="connected" />)

    rerender(<ConnectionBanner connection="reconnecting" />)
    expect(screen.queryByText("正在恢复连接…")).toBeNull()

    act(() => vi.advanceTimersByTime(3_000))
    expect(screen.getByText("正在恢复连接…")).toBeTruthy()
    expect(screen.queryByText(/断开/)).toBeNull()

    rerender(<ConnectionBanner connection="connected" />)
    expect(screen.queryByText("正在恢复连接…")).toBeNull()
  })
})
