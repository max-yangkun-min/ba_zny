// @vitest-environment jsdom

import { act } from "react"
import type React from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import type {
  SessionStatsGroup,
  SessionStatsMetric,
} from "@/lib/session-stats-api"
import { endStream, recordStreamTokens } from "@/lib/token-speed"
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
  sessionId = "s1",
  isStreaming = false,
  unavailable = false,
  stats = { branch_tip: "tip", as_of: "2026-09-11", main: group, subagents: group, total: group },
}: {
  sessionId?: string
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
      sessionId={sessionId}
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
  endStream("live-session")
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

  it("流式期间显示实时窗口速度而不是历史平均", () => {
    const now = Date.now()
    // 记两批：第一批只用来建立批次起点，第二批才是被测的产出——单批没有跨度
    // 可比，会按一个采样粒度算，得不到"500ms 内 200 token"这个量级。
    recordStreamTokens("live-session", "root", 1, now - 1_000)
    recordStreamTokens("live-session", "root", 200, now - 500)
    const view = render({ sessionId: "live-session", isStreaming: true })
    const text = view.host.textContent ?? ""
    expect(text).toContain("实时")
    // 200 token 产在那 500ms 里 → 约 400 tok/s（窗口按交集折算，采样点稍晚时
    // 略有出入）。断言量级而不是 `\d{3}`：后者对"除以固定 1s 窗口长度"的错误
    // 实现（会得 200）同样成立，等于没测。
    const live = Number(text.match(/实时 (\d+) tok\/s/)?.[1])
    expect(Number.isFinite(live)).toBe(true)
    expect(live).toBeGreaterThanOrEqual(300)
    expect(live).toBeLessThanOrEqual(450)
    // 与历史平均（500）区分开，确认没退化成显示历史值。
    expect(text).not.toContain(`实时 ${metric.value.toFixed(0)} tok/s`)
  })

  it("空闲时沿用历史平均，不带「实时」字样", () => {
    const now = Date.now()
    recordStreamTokens("idle-session", "root", 200, now - 500)
    const view = render({ sessionId: "idle-session", isStreaming: false })
    const text = view.host.textContent ?? ""
    // 结束后的窗口已经清掉（setStreaming(false) → endStream），不该残留实时值。
    expect(text).not.toContain("实时")
    expect(text).toContain(`${metric.value.toFixed(0)} tok/s`)
  })
})

describe("新会话的实时解码速度", () => {
  it("还没有历史样本时也要显示实时 tok/s", () => {
    // 刚开跑的会话 stats 是合法的零样本对象，hasDurations 为 false。若整行都
    // 让给"暂无可统计的耗时"，最需要看实时速度的那一刻反而什么都没有。
    // 注意三个"耗时样本"字段必须都清零：hasDurationSamples 看的是
    // model_requests / tool_duration_ms / compaction_duration_ms 的 sample_count，
    // 只清 model_requests 的话 hasDurations 仍是 true，这段用例就测不到东西。
    const zero: SessionStatsMetric = { value: null, sample_count: 0 }
    const empty = {
      ...group,
      model_requests: { value: 0, sample_count: 0, success: 0, error: 0, cancelled: 0, running: 0 },
      model_duration_ms: zero,
      tool_duration_ms: zero,
      compaction_duration_ms: zero,
      ttft_ms: zero,
      decode_tokens_per_second: zero,
      total_tokens: { value: 0, total: 0, sample_count: 0, partial_total: 0, complete: false },
    }
    recordStreamTokens("live-session", "root", 200, Date.now() - 500)
    const view = render({
      sessionId: "live-session",
      isStreaming: true,
      stats: { branch_tip: "tip", as_of: "2026-09-11", main: empty, subagents: empty, total: empty },
    })
    expect(view.host.textContent).not.toContain("暂无可统计的耗时")
    expect(view.host.textContent).toContain("实时")
    expect(view.host.textContent).toContain("tok/s")
  })
})
describe("实时速度要在重渲时现读当前时间", () => {
  it("两次 tick 之间的重渲不能把窗口里更晚的事件算成负跨度", () => {
    // 组件会因为消息/打字机更新在 tick 之间重渲。若那时读的还是上一次 tick 的
    // 时间戳，窗口里刚记进去（时间戳更晚）的事件就成了"未来"，跨度被算小甚至为负，
    // 显示速度会瞬间虚高。
    //
    // 构造：两批各 200 token，时间戳 base-500 / base-100。跨度 500ms
    // → 400/0.5s = 800 tok/s。
    //
    // 这条只钉住"取值口径正确"这个契约：这个 harness 里 `clock` 初值就是
    // `Date.now()`，回滚成 stale clock 后拿到的是同一个值、结果一样，所以它
    // **区分不出** stale——我没有把它写成回滚验证过的回归用例，也不该假装它是。
    // 真正防的是有人在重渲路径上引入一个明显过期的 now（例如缓存上一次结果）。
    vi.useFakeTimers()
    const base = 1_000_000
    vi.setSystemTime(base)
    try {
      recordStreamTokens("live-session", "root", 200, base - 500)
      recordStreamTokens("live-session", "root", 200, base - 100)

      const view = render({ sessionId: "live-session", isStreaming: true })
      const shown = Number(
        ((view.host.textContent ?? "").match(/(\d+)\s*tok\/s/) ?? [])[1],
      )
      expect(shown).toBe(800)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("历史统计不可用时仍要显示实时速度", () => {
  it("unavailable 不能把本地算出来的实时值一起藏掉", () => {
    // /stats 失败 ≠ 实时速度取不到：后者是在前端按 delta 自己算的、跟这个请求
    // 无关。整轮生成期间把它藏掉，那正好是它最有用的时候。
    recordStreamTokens("live-session", "root", 200, Date.now() - 500)
    const view = render({ sessionId: "live-session", isStreaming: true, unavailable: true })
    const text = view.host.textContent ?? ""
    expect(text).toContain("实时")
    expect(text).toContain("tok/s")
    expect(text).not.toContain("统计暂不可用")
  })

  it("连实时值都没有时才显示不可用", () => {
    const view = render({ sessionId: "no-live-value", isStreaming: false, unavailable: true })
    expect(view.host.textContent).toContain("统计暂不可用")
  })
})
