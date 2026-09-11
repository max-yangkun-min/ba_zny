import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import type { SessionStatsGroup } from "@/lib/session-stats-api"
import { SessionStatsBadge } from "./SessionStatsBadge"

vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useState: () => [true, vi.fn()],
}))

describe("会话耗时统计详情", () => {
  it("累加指标显示合计，平均指标仍显示平均值", () => {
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
    const html = renderToStaticMarkup(<SessionStatsBadge
      stats={{ branch_tip: "tip", as_of: "2026-09-11", main: group, subagents: group, total: group }}
      loading={false} stale={false} unavailable={false}
    />)
    for (const label of ["模型耗时（累加）", "工具耗时（累加）", "上下文压缩耗时"]) {
      expect(html).toContain(`${label}</span><span class="tabular-nums">1.0s`)
    }
    expect(html).toContain('平均每轮耗时</span><span class="tabular-nums">500ms')
  })
})
