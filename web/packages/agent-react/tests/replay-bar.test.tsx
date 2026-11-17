// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { ReplayBar } from "../src/components/ReplayBar"

describe("ReplayBar", () => {
  it("lets an owner collapse and reopen controls without changing playback", () => {
    const onSpeedChange = vi.fn()
    const onExit = vi.fn()
    const view = render(
      <ReplayBar isReplay speed={5} onSpeedChange={onSpeedChange} onExit={onExit} />,
    )

    const toggle = screen.getByRole("button", { name: "收起回放控制", expanded: true })
    fireEvent.click(toggle)
    expect(screen.queryByText("正在重现之前的对话")).toBeNull()
    expect(screen.queryByRole("button", { name: "5x" })).toBeNull()
    expect(screen.queryByRole("button", { name: "退出回放" })).toBeNull()
    expect(onSpeedChange).not.toHaveBeenCalled()
    expect(onExit).not.toHaveBeenCalled()

    view.rerender(
      <ReplayBar isReplay speed={2} onSpeedChange={onSpeedChange} onExit={onExit} />,
    )
    fireEvent.click(screen.getByRole("button", { name: "展开回放控制", expanded: false }))
    expect(screen.getByRole("button", { name: "2x", pressed: true })).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "1x" }))
    fireEvent.click(screen.getByRole("button", { name: "退出回放" }))
    expect(onSpeedChange).toHaveBeenCalledExactlyOnceWith(1)
    expect(onExit).toHaveBeenCalledOnce()
  })

  it("lets a read-only viewer expand controls while keeping playback actions disabled", () => {
    render(
      <ReplayBar isReplay speed={5} canControl={false} onSpeedChange={vi.fn()} onExit={vi.fn()} />,
    )

    fireEvent.click(screen.getByRole("button", { name: "收起回放控制" }))
    fireEvent.click(screen.getByRole("button", { name: "展开回放控制" }))
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "5x" }).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "退出回放" }).disabled).toBe(true)
  })
})
