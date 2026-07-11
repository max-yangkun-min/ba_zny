import type { BladeClient } from "@blade-hq/agent-kit/client"
import { MarkdownContent } from "@blade-hq/agent-kit/react"
import { useEffect, useMemo, useRef, useState } from "react"
import { loadStrikeArtifacts, STRIKE_STEPS, type StepArtifact } from "@/lib/session-artifacts"

interface ProcessPanelProps {
  client: BladeClient
  sessionId: string | null
}

function ArtifactMarkdown({ content, sessionId }: { content: string; sessionId: string | null }) {
  return (
    <MarkdownContent
      sessionId={sessionId ?? undefined}
      className="mt-3 text-[12px] leading-5 text-[#4b5565] [&_h1]:mb-2 [&_h1]:text-[14px] [&_h1]:font-bold [&_h1]:text-[#1c2230] [&_h2]:mb-1.5 [&_h2]:mt-3 [&_h2]:text-[13px] [&_h2]:font-bold [&_h2]:text-[#1c2230] [&_h3]:mb-1 [&_h3]:mt-2 [&_h3]:text-[12px] [&_h3]:font-bold [&_h3]:text-[#1c2230] [&_p]:my-1.5 [&_ul]:my-1.5 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-1.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:my-0.5 [&_table]:my-2 [&_table]:w-full [&_table]:border-collapse [&_table]:text-[11px] [&_td]:border [&_td]:border-[#d8dee8] [&_td]:px-1.5 [&_td]:py-1 [&_th]:border [&_th]:border-[#d8dee8] [&_th]:bg-[#f1f4f8] [&_th]:px-1.5 [&_th]:py-1 [&_th]:font-semibold [&_code]:rounded [&_code]:bg-[#eef1f5] [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[11px]"
    >
      {content}
    </MarkdownContent>
  )
}

export function ProcessPanel({ client, sessionId }: ProcessPanelProps) {
  const [artifacts, setArtifacts] = useState<StepArtifact[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({})
  const previousReadyCountRef = useRef<number | null>(null)

  useEffect(() => {
    if (!sessionId) {
      setArtifacts([])
      return
    }

    const currentSessionId = sessionId
    let cancelled = false

    async function refresh() {
      try {
        const next = await loadStrikeArtifacts(client, currentSessionId)
        if (!cancelled) {
          setArtifacts(next)
          setLoadError(null)
        }
      } catch (error) {
        if (!cancelled) {
          setLoadError(error instanceof Error ? error.message : "读取过程产物失败")
        }
      }
    }

    void refresh()
    const timer = window.setInterval(() => void refresh(), 3000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [client, sessionId])

  const artifactByDir = useMemo(
    () => new Map(artifacts.map((artifact) => [artifact.step.dir, artifact])),
    [artifacts],
  )
  const readyCount = artifacts.filter((artifact) => artifact.ready).length
  const processReadyCount = STRIKE_STEPS.slice(0, 8).filter((step) => artifactByDir.get(step.dir)?.ready).length

  useEffect(() => {
    previousReadyCountRef.current = null
  }, [sessionId])

  useEffect(() => {
    const previousReadyCount = previousReadyCountRef.current
    previousReadyCountRef.current = processReadyCount
    if (previousReadyCount === null || processReadyCount <= previousReadyCount) return

    const latestReadyStep = STRIKE_STEPS.slice(0, 8)
      .map((step) => artifactByDir.get(step.dir))
      .filter((artifact): artifact is StepArtifact => Boolean(artifact?.ready))
      .at(-1)
    if (!latestReadyStep) return

    window.requestAnimationFrame(() => {
      cardRefs.current[latestReadyStep.step.id]?.scrollIntoView({
        behavior: "smooth",
        block: "center",
      })
    })
  }, [artifactByDir, processReadyCount])

  return (
    <>
      <div className="flex shrink-0 items-center justify-between border-b border-[#e7ebf1] bg-white px-[18px] py-3">
        <div className="flex items-center gap-2">
          <span className="text-[12.5px] font-bold text-[#1c2230]">过程记录</span>
          <span className="font-mono text-[10.5px] text-[#9aa4b2]">中间数据 · 可复核</span>
        </div>
        <span className="font-mono text-[10.5px] text-[#9aa4b2]">
          {readyCount} / {STRIKE_STEPS.length} 项计算产物
        </span>
      </div>

      <div className="flex flex-1 flex-col gap-4 overflow-y-auto p-[18px]">
        {loadError ? (
          <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
            {loadError}
          </div>
        ) : null}

        {STRIKE_STEPS.slice(0, 8).map((step) => {
          const artifact = artifactByDir.get(step.dir)
          const summary = artifact?.summary?.trim() || null

          return (
            <div
              key={step.id}
              ref={(node) => {
                cardRefs.current[step.id] = node
              }}
              className="rounded-[7px] border border-[#e7ebf1] bg-white p-[15px]"
            >
              <div className="mb-3 flex items-center gap-[9px]">
                <span className="rounded-[3px] bg-[#3a4250] px-1.5 py-0.5 font-mono text-[10px] font-bold text-white">
                  {step.id}
                </span>
                <span className="text-[13px] font-bold text-[#1c2230]">{step.name}</span>
                <span className="ml-auto text-[10.5px] text-[#9aa4b2]">{step.desc}</span>
              </div>

              {artifact?.figureUrl ? (
                <div className="h-[180px] w-full overflow-hidden rounded border border-[#dde3ea] bg-[#f8f9fb]">
                  <img src={artifact.figureUrl} alt={step.name} className="h-full w-full object-cover" />
                </div>
              ) : (
                <div className="flex h-[120px] items-center justify-center rounded border border-dashed border-[#dde3ea] bg-[#f8f9fb] font-mono text-[11px] text-[#9aa4b2]">
                  等待推演执行...
                </div>
              )}

              {summary ? <ArtifactMarkdown content={summary} sessionId={sessionId} /> : null}
            </div>
          )
        })}
      </div>
    </>
  )
}
