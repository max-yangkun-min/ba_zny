// @vitest-environment jsdom

import { act } from "react"
import { createRoot } from "react-dom/client"
import { describe, expect, it, vi } from "vitest"
import { AgentTaskCard } from "./AgentTaskCard"

vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

describe("AgentTaskCard", () => {
  it("折叠时仍显示最新动态，等待回答时自动展开", () => {
    const container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)
    try {
      act(() => root.render(<AgentTaskCard title="检查报告" status="running" activity="读取报表" />))
      const card = container.querySelector("details")!
      expect(card.open).toBe(false)
      expect(card.querySelector("summary")?.textContent).toContain("读取报表")

      act(() => root.render(<AgentTaskCard title="检查报告" status="running" activity="校验合计" />))
      expect(card.querySelector("summary")?.textContent).toContain("校验合计")

      act(() =>
        root.render(
          <AgentTaskCard title="检查报告" status="waiting_input">
            <button type="button">确认范围</button>
          </AgentTaskCard>,
        ),
      )
      expect(card.open).toBe(true)
      expect(container.textContent).toContain("等待回答")
      expect(container.textContent).toContain("确认范围")
      expect(card.querySelector(".motion-safe\\:animate-pulse")).not.toBeNull()

      // 用户手动收起后，回到运行中不再自动展开
      act(() => {
        card.open = false
        card.dispatchEvent(new Event("toggle"))
      })
      expect(card.open).toBe(false)
      act(() => root.render(<AgentTaskCard title="检查报告" status="running" activity="继续核验" />))
      expect(card.querySelector(".motion-safe\\:animate-pulse")).toBeNull()
      expect(card.open).toBe(false)
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })
})
