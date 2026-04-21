import { apiFetchText, useSessionStore } from "@agent/core"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Quote } from "lucide-react"
import { useCallback } from "react"
import { useShipAttackStore } from "../store"
import { type QuoteRef, useQuoteDraftStore } from "./quote-store"

interface Props {
  stepNumber: number
  cardTitle: string
  section: "whole_card" | "key_outputs"
  /** 该 step 的 summary.md 路径（section=whole_card 时必填） */
  summaryFilePath?: string
  /** 该 step 的关键输出文件清单（section=key_outputs 时用） */
  files?: { path: string; fileName: string }[]
}

/**
 * 成果卡片头 / 关键输出 区域的"引用"按钮（R4）。
 *
 * 可见性门控（R4.7）：任一 step 还在 in_progress 时隐藏，避免引用不稳定的
 * 中间产出。
 *
 * content_snapshot 来源（R4.5 要求来自结构化数据源，不从 DOM）：
 * - whole_card：通过 useQuery 拉 summary.md 文本（与 StageCard 的 ExplanationContent
 *   共用 ["session-file", sessionId, path] queryKey，走同一份 tanstack cache）
 * - key_outputs：从 props.files 渲染成 markdown list 字符串
 */
export function QuoteButton({ stepNumber, cardTitle, section, summaryFilePath, files }: Props) {
  const sessionId = useSessionStore((s) => s.activeSessionId)
  const hasInProgress = useShipAttackStore((s) =>
    s.steps.some((step) => step.status === "in_progress"),
  )
  const add = useQuoteDraftStore((s) => s.add)
  const queryClient = useQueryClient()

  // 仅在 whole_card 且路径存在时主动拉取（懒触发：按钮 mount 即查，这样
  // 点击时 snapshot 已缓存；query 失败不阻塞按钮点击，由 handleClick fallback）。
  const { data: summaryText } = useQuery({
    queryKey: ["session-file", sessionId, summaryFilePath],
    queryFn: ({ signal }) =>
      apiFetchText(
        `/api/sessions/${sessionId}/files/${encodeURIComponent(summaryFilePath!)}`,
        { signal },
      ),
    enabled: section === "whole_card" && !!sessionId && !!summaryFilePath,
  })

  const handleClick = useCallback(async () => {
    if (!sessionId) return

    let content_snapshot = ""
    let section_label = ""

    if (section === "whole_card") {
      section_label = "卡片"
      // 先用 useQuery 返回值，万一 mount 太短没拿到就从 cache 取
      if (summaryText != null) {
        content_snapshot = summaryText
      } else if (summaryFilePath) {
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
    } else {
      section_label = "关键输出"
      if (files && files.length > 0) {
        content_snapshot = files.map((f) => `- ${f.fileName}`).join("\n")
      }
    }

    if (!content_snapshot.trim()) {
      return
    }

    const quote: QuoteRef = {
      id: crypto.randomUUID(),
      step_number: stepNumber,
      card_title: cardTitle,
      section,
      section_label,
      content_snapshot,
    }
    add(sessionId, quote)
  }, [add, cardTitle, files, queryClient, section, sessionId, stepNumber, summaryFilePath, summaryText])

  if (hasInProgress) return null

  return (
    <button
      type="button"
      onClick={handleClick}
      title="引用到输入框"
      className="flex h-6 items-center gap-1 rounded-md border border-[hsl(var(--border))] px-1.5 text-[10px] text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring)/0.5)] hover:text-[hsl(var(--foreground))]"
    >
      <Quote size={10} />
      <span>引用</span>
    </button>
  )
}
