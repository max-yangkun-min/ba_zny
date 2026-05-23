import { apiFetchText, useSessionStore } from "@blade-hq/agent-kit/react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Quote } from "lucide-react"
import { useCallback } from "react"
import {
  type ConclusionQuote,
  type FileQuote,
  useQuoteDraftStore,
} from "./quote-store"

/**
 * ship-attack v2 PR6（需求 R4）：引用按钮拆成两个独立组件，替代旧的
 * "整卡 content_snapshot" 单一按钮。
 */

/** 统一的圆角按钮样式 + 图标文案 */
function QuoteIconButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title="引用到输入框"
      className="flex h-6 items-center gap-1 rounded-md border border-[hsl(var(--border))] px-1.5 text-[10px] text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring)/0.5)] hover:text-[hsl(var(--foreground))]"
    >
      <Quote size={10} />
      <span>{label}</span>
    </button>
  )
}

/**
 * "引用结论"按钮（R4.2 / R4.3）。挂在阶段总结文案旁；点击即直接把 summary
 * 正文作为 kind="conclusion" 入选当前 session 的引用 chip 区。
 *
 * summary 文本来自 `summaryFilePath` 对应文件（与 StageCard 的 ExplanationContent
 * 共用 ["session-file", ...] queryKey 以命中同一 tanstack cache）。
 */
export function ConclusionQuoteButton({
  stepNumber,
  stageId,
  cardTitle,
  summaryFilePath,
  hidden = false,
}: {
  stepNumber: number
  stageId: string | null
  cardTitle: string
  summaryFilePath: string
  hidden?: boolean
}) {
  const sessionId = useSessionStore((s) => s.activeSessionId)
  const add = useQuoteDraftStore((s) => s.add)
  const queryClient = useQueryClient()

  // 按钮 mount 即懒拉，点击时 snapshot 大概率已在 cache
  const { data: summaryText } = useQuery({
    queryKey: ["session-file", sessionId, summaryFilePath],
    queryFn: ({ signal }) =>
      apiFetchText(
        `/api/sessions/${sessionId}/files/${encodeURIComponent(summaryFilePath)}`,
        { signal },
      ),
    enabled: !!sessionId && !!summaryFilePath,
  })

  const handleClick = useCallback(async () => {
    if (!sessionId) return

    let content_snapshot = summaryText ?? ""
    if (!content_snapshot) {
      const cached = queryClient.getQueryData<string>([
        "session-file",
        sessionId,
        summaryFilePath,
      ])
      if (cached != null) {
        content_snapshot = cached
      } else {
        try {
          content_snapshot = await queryClient.fetchQuery({
            queryKey: ["session-file", sessionId, summaryFilePath],
            queryFn: ({ signal }) =>
              apiFetchText(
                `/api/sessions/${sessionId}/files/${encodeURIComponent(summaryFilePath)}`,
                { signal },
              ),
          })
        } catch {
          return
        }
      }
    }
    if (!content_snapshot.trim()) return

    const quote: ConclusionQuote = {
      kind: "conclusion",
      id: crypto.randomUUID(),
      step_number: stepNumber,
      stageId,
      card_title: cardTitle,
      section_label: "结论",
      content_snapshot,
    }
    add(sessionId, quote)
  }, [add, cardTitle, queryClient, sessionId, stageId, stepNumber, summaryFilePath, summaryText])

  if (hidden) return null
  return <QuoteIconButton label="引用结论" onClick={handleClick} />
}

/**
 * 单个文件旁的"引用"按钮（R4.4 / R4.5）。点击即把该文件作为 kind="file"
 * 入选引用 chip 区，payload 包含文件路径和文件名。
 */
export function FileQuoteButton({
  stepNumber,
  stageId,
  cardTitle,
  filePath,
  fileName,
  hidden = false,
}: {
  stepNumber: number
  stageId: string | null
  cardTitle: string
  filePath: string
  fileName: string
  hidden?: boolean
}) {
  const sessionId = useSessionStore((s) => s.activeSessionId)
  const add = useQuoteDraftStore((s) => s.add)

  const handleClick = useCallback(() => {
    if (!sessionId) return
    const quote: FileQuote = {
      kind: "file",
      id: crypto.randomUUID(),
      step_number: stepNumber,
      stageId,
      card_title: cardTitle,
      section_label: `文件: ${fileName}`,
      // 后端 whatif_rerun 读 content_snapshot，用文件名作为最低限度的上下文
      content_snapshot: `- ${fileName}`,
      file_path: filePath,
      file_name: fileName,
    }
    add(sessionId, quote)
  }, [add, cardTitle, fileName, filePath, sessionId, stageId, stepNumber])

  if (hidden) return null
  return <QuoteIconButton label="引用" onClick={handleClick} />
}
