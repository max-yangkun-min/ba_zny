import type { BladeClient } from "@blade-hq/agent-kit/client"
import { MarkdownContent } from "@blade-hq/agent-kit/react"
import { useEffect, useMemo, useState } from "react"
import { loadStepArtifact, STRIKE_STEPS, type StepArtifact } from "@/lib/session-artifacts"

interface ReportPanelProps {
  client: BladeClient
  sessionId: string | null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null
}

function firstNumber(...values: unknown[]) {
  for (const value of values) {
    const numeric = asNumber(value)
    if (numeric !== null) return numeric
  }
  return null
}

function scoreLabel(score: number | null) {
  if (score === null) return "等待评估"
  if (score >= 85) return "A级 · 优"
  if (score >= 70) return "B级 · 良"
  return "C级 · 需复核"
}

function ArtifactMarkdown({ content, sessionId }: { content: string; sessionId: string | null }) {
  return (
    <MarkdownContent
      sessionId={sessionId ?? undefined}
      className="text-[12px] leading-5 text-[#4b5565] [&_h1]:mb-2 [&_h1]:text-[14px] [&_h1]:font-bold [&_h1]:text-[#1c2230] [&_h2]:mb-1.5 [&_h2]:mt-3 [&_h2]:text-[13px] [&_h2]:font-bold [&_h2]:text-[#1c2230] [&_h3]:mb-1 [&_h3]:mt-2 [&_h3]:text-[12px] [&_h3]:font-bold [&_h3]:text-[#1c2230] [&_p]:my-1.5 [&_ul]:my-1.5 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-1.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:my-0.5 [&_table]:my-2 [&_table]:w-full [&_table]:border-collapse [&_table]:text-[11px] [&_td]:border [&_td]:border-[#d8dee8] [&_td]:px-1.5 [&_td]:py-1 [&_th]:border [&_th]:border-[#d8dee8] [&_th]:bg-[#f1f4f8] [&_th]:px-1.5 [&_th]:py-1 [&_th]:font-semibold [&_code]:rounded [&_code]:bg-[#eef1f5] [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[11px]"
    >
      {content}
    </MarkdownContent>
  )
}

export function ReportPanel({ client, sessionId }: ReportPanelProps) {
  const [artifact, setArtifact] = useState<StepArtifact | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const finalStep = STRIKE_STEPS[8]

  useEffect(() => {
    if (!sessionId) {
      setArtifact(null)
      return
    }

    const currentSessionId = sessionId
    let cancelled = false

    async function refresh() {
      try {
        const next = await loadStepArtifact(client, currentSessionId, finalStep)
        if (!cancelled) {
          setArtifact(next)
          setLoadError(null)
        }
      } catch (error) {
        if (!cancelled) {
          setLoadError(error instanceof Error ? error.message : "读取最终报告失败")
        }
      }
    }

    void refresh()
    const timer = window.setInterval(() => void refresh(), 3000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [client, finalStep, sessionId])

  const data = artifact?.data ?? null
  const scores = asRecord(data?.scores)
  const finalResult = asRecord(data?.final_result)
  const overall = asNumber(data?.overall)
  const outcome = asString(data?.outcome)
  const totalCost = asNumber(data?.total_cost)
  const scoreRows = useMemo(() => Object.entries(scores ?? {}).slice(0, 9), [scores])
  const enemyLost = firstNumber(data?.b_lost, finalResult?.B_lost)
  const ownLost = firstNumber(data?.a_lost, finalResult?.A_lost)

  return (
    <>
      <div className="flex shrink-0 items-center justify-between border-b border-[#e7ebf1] bg-white px-[18px] py-3">
        <div className="flex items-center gap-2">
          <span className="text-[12.5px] font-bold text-[#1c2230]">作战报告</span>
          <span className="font-mono text-[10.5px] text-[#9aa4b2]">最终产物</span>
        </div>
        <span className="font-mono text-[10.5px] font-semibold text-[#2563c9]">
          {artifact?.ready ? "报告已生成" : "等待产物"}
        </span>
      </div>

      <div className="relative flex h-[32%] min-h-[190px] shrink-0 items-center justify-center overflow-hidden border-b border-[#e7ebf1] bg-[#f3f6fa]">
        {artifact?.figureUrl ? (
          <img src={artifact.figureUrl} alt="最终态势" className="h-full w-full object-cover" />
        ) : (
          <div className="flex flex-col items-center gap-2 font-mono text-[11px] text-[#9aa4b2]">
            <svg className="h-8 w-8 text-[#cdd5df]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 6.75V15m6-6v8.25m.503 3.498 4.875-2.437c.381-.19.622-.58.622-1.006V4.82c0-.836-.88-1.38-1.628-1.006l-3.869 1.934c-.317.159-.69.159-1.006 0L9.503 3.252a1.125 1.125 0 0 0-1.006 0L3.622 5.689C3.24 5.88 3 6.27 3 6.695V19.18c0 .836.88 1.38 1.628 1.006l3.869-1.934c.317-.159.69-.159 1.006 0l4.994 2.497c.317.158.69.158 1.006 0Z" />
            </svg>
            最终态势 · 等待推演完成
          </div>
        )}
      </div>

      <div className="flex flex-1 flex-col gap-[18px] overflow-y-auto p-[18px]">
        {loadError ? (
          <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{loadError}</div>
        ) : null}

        <div className="flex items-center gap-4">
          <div className="flex w-[128px] shrink-0 flex-col items-center justify-center rounded-[9px] border border-[#cfe0d6] bg-[#f1f8f3] px-2 py-[14px]">
            <div className="text-[10px] font-semibold tracking-wider text-[#647084]">综合评分</div>
            <div className="font-mono text-[38px] font-bold leading-none text-[#1c2230]">{overall ?? "--"}</div>
            <div className="-mt-0.5 font-mono text-[11px] text-[#9aa4b2]">/ 100</div>
            <div className="mt-2 rounded-full bg-[#dcefe2] px-3 py-0.5 text-[11px] font-bold text-[#2f8f5b]">
              {scoreLabel(overall)}
            </div>
          </div>
          <div className="flex flex-1 flex-col gap-1 rounded border border-[#e2e7ee] bg-[#f8f9fb] p-3">
            {scoreRows.length > 0 ? (
              scoreRows.map(([key, value]) => {
                const numeric = asNumber(value) ?? 0
                return (
                  <div key={key} className="grid grid-cols-[72px_1fr_34px] items-center gap-2 text-[11px]">
                    <span className="truncate text-[#647084]">{key}</span>
                    <span className="h-1.5 overflow-hidden rounded-full bg-[#dbe3ee]">
                      <span className="block h-full bg-[#2563c9]" style={{ width: `${Math.max(0, Math.min(100, numeric))}%` }} />
                    </span>
                    <span className="text-right font-mono text-[#1c2230]">{numeric}</span>
                  </div>
                )
              })
            ) : (
              <span className="py-6 text-center font-mono text-[11px] text-[#9aa4b2]">雷达评分 · 等待推演完成</span>
            )}
          </div>
        </div>

        <div>
          <div className="mb-[9px] text-[11px] font-bold tracking-wider text-[#3a4250]">打击效果 · 敌编队</div>
          <div className="rounded-md border border-[#f1d0d0] bg-[#fff5f4] px-[11px] py-[9px] text-[12.5px] font-semibold text-[#8f1f1f]">
            {outcome ? `${outcome}${enemyLost !== null ? ` · 敌损 ${enemyLost} 艘` : ""}` : "等待萨尔沃推演结果"}
          </div>
        </div>

        <div>
          <div className="mb-[9px] text-[11px] font-bold tracking-wider text-[#3a4250]">
            我方战损 · 战力保有 <span className="font-mono text-[#9aa4b2]">{ownLost !== null ? `损失 ${ownLost} 艘` : "--"}</span>
          </div>
          <div className="rounded-md border border-[#d3e8d8] bg-[#f2fbf4] px-[11px] py-2.5 text-[12px] font-semibold text-[#2f7d4d]">
            {ownLost !== null ? `己方损失 ${ownLost} 艘，仍可继续评估后续作战窗口。` : "等待推演..."}
          </div>
        </div>

        <div>
          <div className="mb-[9px] text-[11px] font-bold tracking-wider text-[#3a4250]">关键结论</div>
          <div className="rounded-[7px] border border-[#dde3ea] bg-[#f8f9fb] p-3">
            {artifact?.summary?.trim() ? (
              <ArtifactMarkdown content={artifact.summary.trim()} sessionId={sessionId} />
            ) : (
              <span className="text-[12px] leading-5 text-[#4b5565]">推演完成后自动生成...</span>
            )}
          </div>
        </div>

        <div className="border-t border-[#eef1f5] pt-3 font-mono text-[10px] leading-relaxed text-[#9aa4b2]">
          <div>技能 反舰饱和打击推演 · MCP stdio</div>
          <div>结果 {artifact?.ready ? "已生成最终报告" : "等待步骤 9"}</div>
          {totalCost !== null ? <div>费用 {totalCost.toFixed(0)} 万美元</div> : null}
        </div>
      </div>
    </>
  )
}
