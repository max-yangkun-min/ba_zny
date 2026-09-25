import type { ChatMessage, ToolCallInfo } from "@blade-hq/agent-client"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { CurrentPlanPanel } from "../src/chat/CurrentPlanPanel"
import { PLAN_AUTO_COLLAPSE_MS, PlanUpdateBlock } from "../src/components/PlanUpdateBlock"
import { ChatTestProviders, type FakeSession, registerFakeSession, setPlanRevealRevision } from "./chat/test-harness"

function updatePlan(id: string, step: string): ToolCallInfo {
  return {
    id,
    name: "builtin:update_plan",
    arguments: JSON.stringify({ plan: [{ step, status: "in_progress" }] }),
    status: "done",
  }
}

const fakeSessions: FakeSession[] = []

/** 登记的会话在用例结束时注销，避免同名会话串到下一个用例。 */
function track(fake: FakeSession): FakeSession {
  fakeSessions.push(fake)
  return fake
}

afterEach(() => {
  vi.useRealTimers()
  for (const fake of fakeSessions.splice(0)) fake.dispose()
})

describe("PlanUpdateBlock", () => {
  it("实时更新先展开，5 秒后自动折叠", () => {
    vi.useFakeTimers()
    render(
      <PlanUpdateBlock
        toolCall={updatePlan("plan-1", "整理数据")}
        running={true}
        autoReveal
      />,
    )

    expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("true")
    act(() => vi.advanceTimersByTime(PLAN_AUTO_COLLAPSE_MS))
    expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false")
  })

  it("连续更新会重置自动折叠计时", () => {
    vi.useFakeTimers()
    const { rerender } = render(
      <PlanUpdateBlock
        toolCall={updatePlan("plan-1", "整理数据")}
        running={true}
        autoReveal
      />,
    )
    act(() => vi.advanceTimersByTime(4_000))
    rerender(
      <PlanUpdateBlock
        toolCall={updatePlan("plan-2", "生成报告")}
        running={true}
        autoReveal
      />,
    )
    act(() => vi.advanceTimersByTime(1_001))

    expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("true")
    expect(screen.getByText("生成报告")).toBeTruthy()

    act(() => vi.advanceTimersByTime(3_999))
    expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false")
  })

  it("用户手动展开后不再被本轮计时覆盖", () => {
    vi.useFakeTimers()
    render(
      <PlanUpdateBlock
        toolCall={updatePlan("plan-1", "核对结果")}
        running={true}
        autoReveal
      />,
    )
    const button = screen.getByRole("button")
    fireEvent.click(button)
    fireEvent.click(button)
    act(() => vi.advanceTimersByTime(PLAN_AUTO_COLLAPSE_MS))

    expect(button.getAttribute("aria-expanded")).toBe("true")
  })

  it("running 只控制状态图标，不再把历史计划误判成实时更新", () => {
    const { rerender } = render(
      <PlanUpdateBlock
        toolCall={updatePlan("history-plan-1", "旧历史任务")}
        running={true}
      />,
    )
    rerender(
      <PlanUpdateBlock
        toolCall={updatePlan("history-plan-2", "刷新后的历史任务")}
        running={true}
      />,
    )

    expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false")

    rerender(
      <PlanUpdateBlock toolCall={updatePlan("live-plan", "本轮实时任务")} autoReveal={true} />,
    )
    expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("true")
  })
})

describe("CurrentPlanPanel", () => {
  it("从历史消息展示最新成功的任务进度并保持收起", () => {
    const messages: ChatMessage[] = [
      {
        role: "assistant",
        content: "",
        status: "completed",
        tool_calls: [updatePlan("plan-1", "历史任务")],
      },
    ]
    track(registerFakeSession("plan-history", { messages, isStreaming: false }))
    render(<CurrentPlanPanel sessionId="plan-history" />, { wrapper: ChatTestProviders })

    expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false")
    expect(screen.getAllByText("历史任务")).toHaveLength(2)
  })

  it("只有实时揭示计数前进才展开，随后 5 秒折叠", () => {
    vi.useFakeTimers()
    const liveMessages: ChatMessage[] = [
      {
        role: "assistant",
        content: "",
        status: "completed",
        tool_calls: [updatePlan("plan-live", "实时任务")],
      },
    ]
    const fake = track(registerFakeSession("plan-live", { messages: [], isStreaming: true }))
    render(<CurrentPlanPanel sessionId="plan-live" />, { wrapper: ChatTestProviders })
    act(() => {
      fake.update({ messages: liveMessages })
      setPlanRevealRevision("plan-live", 1)
    })

    expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("true")
    act(() => vi.advanceTimersByTime(PLAN_AUTO_COLLAPSE_MS))
    expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false")
  })

  it("历史加载（计数不变）时不展开", () => {
    const fake = track(registerFakeSession("plan-history-load", { messages: [] }))
    render(<CurrentPlanPanel sessionId="plan-history-load" />, { wrapper: ChatTestProviders })
    act(() => {
      fake.update({
        messages: [
          { role: "assistant", content: "", status: "completed", tool_calls: [updatePlan("p", "补进来的任务")] },
        ],
      })
    })
    expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false")
  })
})
