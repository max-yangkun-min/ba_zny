// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ConnectionStatus } from "@blade-hq/agent-client"
import { ConnectionBanner } from "../../src/chat/ConnectionBanner"

vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.useFakeTimers()
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
})

function renderBanner(connection: ConnectionStatus, hasEverConnected?: boolean) {
  act(() => root.render(<ConnectionBanner connection={connection} hasEverConnected={hasEverConnected} />))
}

function advance(ms: number) {
  act(() => vi.advanceTimersByTime(ms))
}

describe("ConnectionBanner", () => {
  it("首次连接和短暂断线不显示错误，超时后逐级提示", () => {
    renderBanner("connecting")

    expect(container.textContent).toBe("")
    advance(2_999)
    expect(container.textContent).toBe("")

    advance(1)
    expect(container.textContent).toContain("正在连接…")
    expect(container.textContent).not.toContain("断开")

    renderBanner("connected")
    expect(container.textContent).toBe("")

    // 连上过之后再断开：文案是「恢复连接」
    renderBanner("disconnected")
    advance(3_000)
    expect(container.textContent).toContain("正在恢复连接…")
    expect(container.textContent).not.toContain("断开")

    advance(12_000)
    expect(container.textContent).toContain("暂时无法恢复连接")
  })

  it("App 回到前台时重新给连接恢复留出容错时间", () => {
    renderBanner("disconnected", true)
    advance(15_000)
    expect(container.textContent).toContain("暂时无法恢复连接")

    act(() => window.dispatchEvent(new Event("blade:app-active")))
    expect(container.textContent).toBe("")

    advance(3_000)
    expect(container.textContent).toContain("正在恢复连接…")
  })
})
