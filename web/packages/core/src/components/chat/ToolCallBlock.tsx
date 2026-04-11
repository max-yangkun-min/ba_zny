import { Check, ChevronRight, Eye, Loader2, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { apiFetchText, getAuthedUrl } from "../../api/client"
import { cn } from "../../lib/utils"
import type { ToolCallInfo } from "../../schemas/message"
import { useSessionStore } from "../../stores/session-store"
import { useUiStore } from "../../stores/ui-store"
import {
  AskUserQuestionBlock,
  type AskUserAnswerData,
  parseAskUserQuestion,
} from "./AskUserQuestionBlock"
import {
  extractToolFilePath,
  getToolDisplayLabel,
  getToolStatusLabel,
  getToolTone,
} from "./display-utils"
import { ResourceHtmlIframe } from "./ResourceHtmlIframe"

function FilePathLink({ filePath, sessionId }: { filePath: string; sessionId?: string }) {
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const pushArtifact = useUiStore((s) => s.pushArtifact)
  const resolvedSessionId = sessionId ?? activeSessionId

  const fileName = filePath.split("/").pop() ?? filePath

  const handleClick = async () => {
    if (!resolvedSessionId) return
    const ext = fileName.split(".").pop()?.toLowerCase() ?? ""
    const imgExts = ["png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "bmp"]
    const fileUrl = getAuthedUrl(`/api/sessions/${resolvedSessionId}/files/${encodeURIComponent(filePath)}`)

    // Image: open directly with API URL
    if (imgExts.includes(ext)) {
      pushArtifact({ type: "image", content: fileUrl, title: fileName, key: filePath })
      return
    }
    // PDF: open in iframe with API URL
    if (ext === "pdf") {
      pushArtifact({ type: "pdf", content: fileUrl, title: fileName, key: filePath })
      return
    }
    // Text files: fetch content
    try {
      const content = await apiFetchText(
        `/api/sessions/${resolvedSessionId}/files/${encodeURIComponent(filePath)}`,
      )
      const mdExts = ["md", "markdown"]
      const htmlExts = ["html", "htm"]

      let type: "file" | "markdown" | "html" = "file"
      if (mdExts.includes(ext)) type = "markdown"
      else if (htmlExts.includes(ext)) type = "html"

      pushArtifact({ type, content, title: fileName, key: filePath })
    } catch {
      // Silently fail -- file may not exist in sandbox
    }
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      className="inline-flex items-center gap-1 text-blue-400 hover:text-blue-300 hover:underline cursor-pointer font-mono"
      title={`预览 ${filePath}`}
    >
      {fileName}
    </button>
  )
}

interface Props {
  toolCall: ToolCallInfo
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  answered?: boolean
  answerData?: AskUserAnswerData
  sessionId?: string
  sessionStatus?: string
  level?: 1 | 2
}

export function ToolCallBlock({
  toolCall,
  onAnswer,
  answered,
  answerData,
  sessionId: providedSessionId,
  sessionStatus,
  level = 1,
}: Props) {
  const [expanded, setExpanded] = useState(toolCall.status === "error")
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const resolvedSessionId = providedSessionId ?? activeSessionId ?? undefined
  const pushArtifact = useUiStore((s) => s.pushArtifact)
  const resourceHtml = extractResourceHtml(toolCall.result)
  const pushedKeyRef = useRef<string | null>(null)

  // Auto-push to preview panel for "preview" location (in effect to avoid render-phase side effect)
  const previewKey = resourceHtml?.location === "preview" ? `resource-html-${toolCall.id}` : null
  useEffect(() => {
    if (previewKey && resourceHtml && pushedKeyRef.current !== previewKey) {
      pushedKeyRef.current = previewKey
      pushArtifact({
        type: "resource-html",
        content: resourceHtml.html,
        title: toolCall.display_name ?? toolCall.name,
        key: previewKey,
      })
    }
  }, [previewKey, resourceHtml, pushArtifact, toolCall.display_name, toolCall.name])

  // Special rendering for AskUserQuestion
  if (toolCall.name === "AskUserQuestion" && toolCall.result) {
    const askData = parseAskUserQuestion(toolCall.result)
    if (askData && onAnswer && sessionStatus) {
      return (
        <AskUserQuestionBlock
          data={askData}
          answered={!!answered || !!answerData}
          toolCallId={toolCall.id}
          sessionStatus={sessionStatus}
          answerData={answerData}
          onAnswer={onAnswer}
        />
      )
    }
  }

  const filePath = extractToolFilePath(toolCall)
  const tone = getToolTone(toolCall.status)
  const displayName = getToolDisplayLabel(toolCall)
  const borderWidthClass = level === 2 ? "border-l-[2px]" : "border-l-[3px]"
  const indentClass = level === 2 ? "ml-3" : "ml-4"
  const toneClass =
    tone === "red"
      ? "border-l-red-500"
      : tone === "amber"
        ? "border-l-amber-400"
        : tone === "blue"
          ? "border-l-blue-500"
          : "border-l-[hsl(var(--primary))]"

  const statusIcon =
    toolCall.status === "pending" ? (
      <Loader2 size={11} className="animate-spin" />
    ) : toolCall.status === "cancelled" || toolCall.status === "error" ? (
      <X size={11} />
    ) : (
      <Check size={11} />
    )

  const statusTextClass =
    tone === "red"
      ? "text-red-300"
      : tone === "amber"
        ? "text-amber-300"
        : tone === "blue"
          ? "text-blue-300"
          : "text-[hsl(var(--primary))]"

  return (
    <div className={cn(indentClass, "text-xs")}>
      <div
        className={cn(borderWidthClass, toneClass, "flex items-center gap-2 px-3 py-2")}
      >
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left transition-colors hover:bg-white/3 focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
        >
          <ChevronRight
            size={11}
            className={cn(
              "shrink-0 text-[hsl(var(--muted-foreground))] transition-transform",
              expanded && "rotate-90",
            )}
          />
          <span className={cn("flex shrink-0 items-center gap-1 text-[10px]", statusTextClass)}>
            {statusIcon}
            <span>{getToolStatusLabel(toolCall.status)}</span>
          </span>
          <span className="truncate font-medium text-[hsl(var(--foreground))]">{displayName}</span>
        </button>
        {resourceHtml?.location === "preview" && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              pushArtifact({
                type: "resource-html",
                content: resourceHtml.html,
                title: toolCall.display_name ?? toolCall.name,
                key: `resource-html-${toolCall.id}`,
              })
            }}
            className="shrink-0 flex items-center gap-1 text-[10px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] transition-colors"
            title="在预览面板中打开"
          >
            <Eye size={11} />
            <span>预览</span>
          </button>
        )}
        {filePath && (
          <span className="min-w-0 shrink-0 text-[hsl(var(--muted-foreground))]">
            <FilePathLink filePath={filePath} sessionId={resolvedSessionId} />
          </span>
        )}
      </div>
      {resourceHtml?.location === "inline" && (
        <div className="mt-1 ml-4">
          <ResourceHtmlIframe html={resourceHtml.html} sessionId={resolvedSessionId ?? ""} />
        </div>
      )}
      {expanded && (
        <div className="ml-4 mt-1 rounded-xl bg-[hsl(var(--card))] px-3 py-3">
          <div className="mb-1 text-[10px] uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
            参数
          </div>
          <pre className="overflow-x-auto whitespace-pre-wrap rounded-md bg-[hsl(var(--muted))] p-2 font-mono text-[11px] text-[hsl(var(--foreground))]">
            {formatArgs(toolCall.arguments)}
          </pre>
          {toolCall.result != null && (
            <>
              <div className="mb-1 mt-3 text-[10px] uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
                结果
              </div>
              <pre
                className={cn(
                  "max-h-[400px] overflow-auto whitespace-pre-wrap rounded-md p-2 font-mono text-[11px]",
                  toolCall.status === "error"
                    ? "bg-[hsl(var(--destructive)/0.05)] text-[hsl(var(--destructive))]"
                    : "bg-[hsl(var(--muted))] text-[hsl(var(--foreground))]",
                )}
              >
                {toolCall.result}
              </pre>
            </>
          )}
        </div>
      )}
    </div>
  )
}

function formatArgs(args: string): string {
  try {
    return JSON.stringify(JSON.parse(args), null, 2)
  } catch {
    return args
  }
}

interface ResourceHtmlMeta {
  html: string
  location: "inline" | "preview"
}

/** Extract _meta.ui.resourceHTML from a JSON tool result. */
function extractResourceHtml(result: string | null | undefined): ResourceHtmlMeta | null {
  if (!result) return null
  try {
    const parsed = JSON.parse(result)
    const html = parsed?._meta?.ui?.resourceHTML
    if (typeof html !== "string" || !html) return null
    const location = parsed?._meta?.ui?.config?.location === "inline" ? "inline" : "preview"
    return { html, location }
  } catch {
    return null
  }
}
