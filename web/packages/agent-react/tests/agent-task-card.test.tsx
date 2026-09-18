import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { AgentTaskCard } from "../src/components/AgentTaskCard"

describe("AgentTaskCard", () => {
  it("keeps latest activity visible while collapsed and opens when a question arrives", () => {
    const { container, rerender } = render(<AgentTaskCard title="检查报告" status="running" activity="读取报表" />)
    const card = container.querySelector("details")!
    expect(card.open).toBe(false)
    expect(card.querySelector("summary")?.textContent).toContain("读取报表")
    rerender(<AgentTaskCard title="检查报告" status="running" activity="校验合计" />)
    expect(card.querySelector("summary")?.textContent).toContain("校验合计")
    rerender(<AgentTaskCard title="检查报告" status="waiting_input"><button type="button">确认范围</button></AgentTaskCard>)
    expect(card.open).toBe(true)
    expect(screen.getByText("等待回答")).toBeTruthy()
    expect(screen.getByText("确认范围")).toBeTruthy()
    expect(card.querySelector(".motion-safe\\:animate-pulse")).not.toBeNull()
    card.open = false
    fireEvent(card, new Event("toggle"))
    expect(card.open).toBe(false)
    rerender(<AgentTaskCard title="检查报告" status="running" activity="继续核验" />)
    expect(card.querySelector(".motion-safe\\:animate-pulse")).toBeNull()
    expect(card.open).toBe(false)
  })
})
