// @vitest-environment jsdom

import { act } from "react"
import type React from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it } from "vitest"
import type {
  SessionStatsGroup,
} from "@/lib/session-stats-api"
import { SessionStatsBadge } from "./SessionStatsBadge"

const metric = { value: 500, total: 1000, sample_count: 2 }
const group: SessionStatsGroup = {
  model_requests: { value: 2, sample_count: 2, success: 2, error: 0, cancelled: 0, running: 0 },
  model_duration_ms: metric,
  tool_duration_ms: metric,
  compaction_duration_ms: metric,
  ttft_ms: metric,
  first_token_delivery_ms: metric,
  decode_tokens_per_second: metric,
  chat_turn_duration_ms: metric,
  subagent_run_duration_ms: metric,
  prompt_tokens: metric,
  completion_tokens: metric,
  total_tokens: { ...metric, partial_total: 1000, complete: true },
  cache_hit_ratio: { value: null, sample_count: 0 },
  subagent_run_count: 0,
}

function render({
  isStreaming = false,
  unavailable = false,
  stats = { branch_tip: "tip", as_of: "2026-09-11", main: group, subagents: group, total: group },
}: {
  isStreaming?: boolean
  unavailable?: boolean
  stats?: React.ComponentProps<typeof SessionStatsBadge>["stats"]
} = {}) {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const element = (
    <SessionStatsBadge
      isStreaming={isStreaming}
      stats={stats}
      loading={false} stale={false} unavailable={unavailable}
    />
  )
  act(() => {
    root.render(element)
  })
  return {
    host,
    /** 重渲（不重挂载）：模拟 tick 之间因为消息/打字机更新而重渲。 */
    rerender() {
      act(() => root.render(element))
    },
    click() {
      const button = host.querySelector("button")
      act(() => button?.dispatchEvent(new MouseEvent("click", { bubbles: true })))
    },
  }
}

afterEach(() => {
  document.body.innerHTML = ""
})

describe("会话耗时统计详情", () => {
  it("累加指标显示合计，平均指标仍显示平均值", () => {
    const view = render()
    const button = view.host.querySelector("button")
    expect(button?.textContent).toBe("详情")
    view.click()
    // 详情走弹窗（portal 到 body），不再撑开输入框。
    const dialog = document.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    const html = dialog!.innerHTML
    for (const label of ["模型耗时（累加）", "工具耗时（累加）", "上下文压缩耗时"]) {
      expect(html).toContain(`${label}</span><span class="tabular-nums">1.0s`)
    }
    expect(html).toContain('平均每轮耗时</span><span class="tabular-nums">500ms')
  })

  it("空闲时显示历史平均解码速度", () => {
    const view = render({ isStreaming: false })
    expect(view.host.textContent).toContain(`${metric.value.toFixed(0)} tok/s`)
    expect(view.host.textContent).not.toContain("实时")
  })

  it("流式期间仍显示已完成请求的真实速度，不按到达文本估算", () => {
    const view = render({ isStreaming: true })
    expect(view.host.textContent).toContain("平均生成 500 tok/s")
    expect(view.host.textContent).toContain("已完成请求")
    expect(view.host.textContent).not.toContain("实时")
  })

  it("统计不可用时不显示猜测的速度", () => {
    const view = render({ isStreaming: true, unavailable: true })
    expect(view.host.textContent).toContain("统计暂不可用")
    expect(view.host.textContent).not.toContain("tok/s")
  })

  it("缺少完整速度样本时显示未知", () => {
    const unknown = { ...group, decode_tokens_per_second: { value: null, sample_count: 0 } }
    const view = render({ isStreaming: true, stats: {
      branch_tip: "tip", as_of: "2026-09-18", main: unknown, subagents: unknown, total: unknown,
    } })
    expect(view.host.textContent).toContain("平均生成速度 —")
    expect(view.host.textContent).not.toContain("tok/s")
  })
})
