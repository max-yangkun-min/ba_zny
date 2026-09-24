import type { FinalArtifact, PostChatFollowup, ResultFeedback as SavedResultFeedback, ResultFeedbackReason } from "@blade-hq/agent-client/internal"
import { ArrowRight, ArrowUpRight, ChevronDown, Globe, Sparkles } from "lucide-react"
import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react"
import { cn } from "../lib/utils"
import { useBladeClient } from "../context"

export type FollowupInteractionEvent =
  | {
      type: "suggestions_shown"
      sessionId?: string
      assistantEntryId: string
      count: number
    }
  | {
      type: "suggestion_adopted"
      sessionId?: string
      assistantEntryId: string
      suggestionIndex: number
    }
  | {
      type: "artifact_shown"
      sessionId?: string
      assistantEntryId: string
      artifactIndex: number
      artifactKind: FinalArtifact["kind"]
    }
  | {
      type: "artifact_opened"
      sessionId?: string
      assistantEntryId: string
      artifactIndex: number
      artifactKind: FinalArtifact["kind"]
    }
  | {
      type: "artifact_download_started"
      sessionId?: string
      assistantEntryId: string
      artifactIndex: number
      artifactKind: "file"
    }
  | {
      type: "artifact_download_succeeded"
      sessionId?: string
      assistantEntryId: string
      artifactIndex: number
      artifactKind: "file"
    }
  | {
      type: "result_feedback_shown"
      sessionId?: string
      assistantEntryId: string
    }
  | {
      type: "result_feedback_submitted"
      sessionId?: string
      assistantEntryId: string
      helpful: boolean
      reason: ResultFeedbackReason | null
      updatedAt: string
    }

function emitInteraction(
  callback: ((event: FollowupInteractionEvent) => void) | undefined,
  event: FollowupInteractionEvent,
) {
  try {
    callback?.(event)
  } catch {
    // 宿主的分析回调不得阻断 SDK 交互。
  }
}

function basename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path
}

function ArtifactCard({
  artifact,
  sessionId,
  assistantEntryId,
  artifactIndex,
  onInteraction,
  onArtifactOpened,
}: {
  artifact: FinalArtifact
  sessionId?: string
  assistantEntryId: string
  artifactIndex: number
  onInteraction?: (event: FollowupInteractionEvent) => void
  onArtifactOpened: (artifactIndex: number, artifactKind: FinalArtifact["kind"]) => void
}) {
  const client = useBladeClient()
  const [downloading, setDownloading] = useState(false)
  const name = artifact.label || basename(artifact.target)

  if (artifact.kind === "link") {
    return (
      <a
        href={artifact.target}
        target="_blank"
        rel="noopener noreferrer"
        onClick={() => onArtifactOpened(artifactIndex, "link")}
        title={`${name}\n${artifact.target}`}
        className="group relative flex min-w-0 items-center gap-1.5 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1.5 text-xs text-[hsl(var(--card-foreground))] hover:bg-[hsl(var(--accent))]"
      >
        <Globe size={15} className="shrink-0 text-[hsl(var(--primary))]" />
        <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
        <ArrowUpRight size={13} className="absolute right-2 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100" />
      </a>
    )
  }

  const fileName = basename(artifact.target)
  const downloadUrl = sessionId
    ? client.buildAuthedUrl(
        `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(artifact.target)}`,
      )
    : undefined

  const handleDownload = async (event: MouseEvent<HTMLAnchorElement>) => {
    // 修饰键点击保留标准链接语义；普通点击走 SDK，保证跨域和 token 刷新可用。
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    if (!sessionId || downloading) return
    setDownloading(true)
    emitInteraction(onInteraction, {
      type: "artifact_download_started",
      sessionId,
      assistantEntryId,
      artifactIndex,
      artifactKind: "file",
    })
    try {
      await client.sessions.downloadFile(sessionId, artifact.target, fileName)
      emitInteraction(onInteraction, {
        type: "artifact_download_succeeded",
        sessionId,
        assistantEntryId,
        artifactIndex,
        artifactKind: "file",
      })
    } catch {
      // 下载失败不能误报成功，也不影响其余聊天交互。
    } finally {
      setDownloading(false)
    }
  }

  return (
    <a
      href={downloadUrl}
      download={fileName}
      onClick={handleDownload}
      title={fileName}
      aria-label={`下载文件：${fileName}`}
      aria-disabled={!sessionId || undefined}
      aria-busy={downloading || undefined}
      className="min-w-0 cursor-pointer break-all text-xs text-[hsl(var(--primary))] underline aria-disabled:cursor-not-allowed aria-disabled:opacity-60 aria-busy:cursor-wait"
    >
      {fileName}
    </a>
  )
}

const FEEDBACK_REASONS: Array<{ value: ResultFeedbackReason; label: string }> = [
  { value: "not_solved", label: "没解决问题" },
  { value: "inaccurate", label: "内容不准确" },
  { value: "incomplete", label: "内容不完整" },
  { value: "needs_major_changes", label: "需要大量修改" },
  { value: "too_slow", label: "太慢" },
  { value: "other", label: "其他" },
]

function feedbackReasonLabel(reason: ResultFeedbackReason | null): string | null {
  return FEEDBACK_REASONS.find((item) => item.value === reason)?.label ?? null
}

export function HistoricalResultFeedback({ feedback }: { feedback: SavedResultFeedback }) {
  const label = feedbackReasonLabel(feedback.reason)
  return (
    <section
      aria-label="历史结果反馈"
      className="mt-3 w-fit max-w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.2)] px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]"
    >
      <span>你对此轮结果的评价：{feedback.helpful ? "有帮助" : "没帮助"}</span>
      {label ? <span> · {label}</span> : null}
    </section>
  )
}

function ResultFeedback({
  followup,
  sessionId,
  isViewer,
  onInteraction,
  savedFeedback,
  onFeedbackSaved,
}: {
  followup: PostChatFollowup
  sessionId?: string
  isViewer: boolean
  onInteraction?: (event: FollowupInteractionEvent) => void
  savedFeedback?: SavedResultFeedback
  onFeedbackSaved?: (feedback: SavedResultFeedback) => void
}) {
  const client = useBladeClient()
  const [saved, setSaved] = useState<SavedResultFeedback | null>(savedFeedback ?? null)
  const [helpful, setHelpful] = useState<boolean | null>(savedFeedback?.helpful ?? null)
  const [reason, setReason] = useState<ResultFeedbackReason | null>(savedFeedback?.reason ?? null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState(false)
  const reportedShown = useRef(false)
  const latestChoice = useRef<{
    helpful: boolean
    reason: ResultFeedbackReason | null
  } | null>(null)
  const eligible = followup.feedback_eligible === true && Boolean(sessionId) && !isViewer

  useEffect(() => {
    if (!eligible || reportedShown.current) return
    reportedShown.current = true
    emitInteraction(onInteraction, {
      type: "result_feedback_shown",
      sessionId,
      assistantEntryId: followup.assistant_entry_id,
    })
  }, [eligible, followup.assistant_entry_id, onInteraction, sessionId])

  useEffect(() => {
    if (!savedFeedback || latestChoice.current) return
    setSaved(savedFeedback)
    setHelpful(savedFeedback.helpful)
    setReason(savedFeedback.reason)
  }, [savedFeedback])

  const submit = useCallback(
    async (nextHelpful: boolean, nextReason: ResultFeedbackReason | null) => {
      if (!sessionId) return
      const choice = { helpful: nextHelpful, reason: nextReason }
      latestChoice.current = choice
      setHelpful(nextHelpful)
      setReason(nextReason)
      setSaving(true)
      setSaveError(false)
      try {
        const result = await client.sessions.putResultFeedback(
          sessionId,
          followup.assistant_entry_id,
          choice,
        )
        if (latestChoice.current !== choice) return
        setSaved(result)
        onFeedbackSaved?.(result)
        emitInteraction(onInteraction, {
          type: "result_feedback_submitted",
          sessionId,
          assistantEntryId: followup.assistant_entry_id,
          helpful: result.helpful,
          reason: result.reason,
          updatedAt: result.updated_at,
        })
      } catch {
        if (latestChoice.current === choice) setSaveError(true)
      } finally {
        if (latestChoice.current === choice) setSaving(false)
      }
    },
    [client, followup.assistant_entry_id, onFeedbackSaved, onInteraction, sessionId],
  )

  if (!eligible) return null
  return (
    <section
      aria-label="结果反馈"
      className="flex flex-col gap-2 border-t border-[hsl(var(--border))] pt-3"
    >
      <div className="text-xs font-medium text-[hsl(var(--muted-foreground))]">
        目前的整体结果有帮助吗？
      </div>
      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          aria-pressed={helpful === true}
          disabled={saving}
          onClick={() => void submit(true, null)}
          className="rounded-lg border border-[hsl(var(--border))] px-2.5 py-1.5 text-xs aria-pressed:bg-[hsl(var(--primary)/0.1)] disabled:opacity-60"
        >
          有帮助
        </button>
        <button
          type="button"
          aria-pressed={helpful === false}
          disabled={saving}
          onClick={() => void submit(false, reason)}
          className="rounded-lg border border-[hsl(var(--border))] px-2.5 py-1.5 text-xs aria-pressed:bg-[hsl(var(--primary)/0.1)] disabled:opacity-60"
        >
          没帮助
        </button>
      </div>
      {helpful === false ? (
        <div className="flex flex-wrap gap-1.5" aria-label="没帮助的主要原因">
          {FEEDBACK_REASONS.map((item) => (
            <button
              key={item.value}
              type="button"
              aria-pressed={reason === item.value}
              disabled={saving}
              onClick={() => void submit(false, item.value)}
              className="rounded-full bg-[hsl(var(--muted)/0.62)] px-2.5 py-1 text-[11px] aria-pressed:bg-[hsl(var(--primary)/0.14)] disabled:opacity-60"
            >
              {item.label}
            </button>
          ))}
        </div>
      ) : null}
      {saveError ? (
        <div className="flex items-center gap-2 text-xs text-[hsl(var(--destructive))]">
          <span>反馈暂未保存，可重试</span>
          <button
            type="button"
            className="underline"
            onClick={() => {
              const choice = latestChoice.current
              if (choice) void submit(choice.helpful, choice.reason)
            }}
          >
            重试
          </button>
        </div>
      ) : saved ? (
        <div className="text-[11px] text-[hsl(var(--muted-foreground))]">已保存，可随时修改</div>
      ) : null}
    </section>
  )
}

export function PostChatFollowupBlock({
  followup,
  sessionId,
  onSuggestion,
  isViewer = false,
  onInteraction,
  savedFeedback,
  onFeedbackSaved,
  className,
  suggestionClassName,
}: {
  followup: PostChatFollowup
  sessionId?: string
  onSuggestion?: (value: string) => void
  isViewer?: boolean
  onInteraction?: (event: FollowupInteractionEvent) => void
  savedFeedback?: SavedResultFeedback
  onFeedbackSaved?: (feedback: SavedResultFeedback) => void
  /** 追加到跟进区根节点的类（`ChatViewClassNames.followup`）。 */
  className?: string
  /** 追加到每个「下一步」建议按钮的类（`ChatViewClassNames.followupAction`）。 */
  suggestionClassName?: string
}) {
  const [expanded, setExpanded] = useState(false)
  const adopted = useRef(new Set<number>())
  const reportedSuggestions = useRef(false)
  const reportedArtifacts = useRef(new Set<number>())
  const openedArtifacts = useRef(new Set<number>())
  const artifacts = followup.final_artifacts ?? []
  const visibleArtifacts = expanded ? artifacts : artifacts.slice(0, 3)
  useEffect(() => {
    if (!reportedSuggestions.current && followup.suggestions.length > 0) {
      reportedSuggestions.current = true
      emitInteraction(onInteraction, {
        type: "suggestions_shown",
        sessionId,
        assistantEntryId: followup.assistant_entry_id,
        count: followup.suggestions.length,
      })
    }
    for (let artifactIndex = 0; artifactIndex < visibleArtifacts.length; artifactIndex += 1) {
      if (reportedArtifacts.current.has(artifactIndex)) continue
      const artifact = visibleArtifacts[artifactIndex]
      if (!artifact) continue
      reportedArtifacts.current.add(artifactIndex)
      emitInteraction(onInteraction, {
        type: "artifact_shown",
        sessionId,
        assistantEntryId: followup.assistant_entry_id,
        artifactIndex,
        artifactKind: artifact.kind,
      })
    }
  }, [
    followup.assistant_entry_id,
    followup.suggestions.length,
    onInteraction,
    sessionId,
    visibleArtifacts,
  ])
  const reportArtifactOpened = useCallback(
    (artifactIndex: number, artifactKind: FinalArtifact["kind"]) => {
      if (openedArtifacts.current.has(artifactIndex)) return
      openedArtifacts.current.add(artifactIndex)
      emitInteraction(onInteraction, {
        type: "artifact_opened",
        sessionId,
        assistantEntryId: followup.assistant_entry_id,
        artifactIndex,
        artifactKind,
      })
    },
    [followup.assistant_entry_id, onInteraction, sessionId],
  )
  if (
    !followup.recaption &&
    artifacts.length === 0 &&
    followup.suggestions.length === 0 &&
    !followup.feedback_eligible
  )
    return null

  return (
    <div
      part="followup"
      className={cn(
        "blade-chat-followup mt-3 flex w-fit max-w-full flex-col gap-3 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.28)] p-3 sm:max-w-[680px]",
        className,
      )}
    >
      {followup.recaption || artifacts.length > 0 ? (
        <section aria-label="本轮小结" className="flex flex-col gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-[hsl(var(--muted-foreground))]">
            <Sparkles size={14} />
            本轮小结
          </div>
          {followup.recaption ? <p className="text-[13px] leading-5">{followup.recaption}</p> : null}
          {artifacts.length > 0 ? (
            <>
              <div className="grid max-w-full grid-cols-3 gap-1.5">
                {visibleArtifacts.map((artifact, artifactIndex) => (
                  <ArtifactCard
                    key={`${artifact.kind}:${artifactIndex}`}
                    artifact={artifact}
                    sessionId={sessionId}
                    assistantEntryId={followup.assistant_entry_id}
                    artifactIndex={artifactIndex}
                    onInteraction={onInteraction}
                    onArtifactOpened={reportArtifactOpened}
                  />
                ))}
              </div>
              {artifacts.length > 3 ? (
                <button
                  type="button"
                  onClick={() => setExpanded((value) => !value)}
                  aria-expanded={expanded}
                  className="flex w-fit items-center gap-0.5 text-[11px] text-[hsl(var(--muted-foreground))]"
                >
                  {expanded ? "收起" : `展开 ${artifacts.length - 3} 个`}
                  <ChevronDown size={13} className={expanded ? "rotate-180" : undefined} />
                </button>
              ) : null}
            </>
          ) : null}
        </section>
      ) : null}
      {followup.suggestions.length > 0 ? (
        <section aria-label="下一步建议" className="flex flex-col gap-1.5">
          <div className="text-xs font-medium text-[hsl(var(--muted-foreground))]">下一步可以</div>
          {followup.suggestions.map((suggestion, suggestionIndex) => (
            <button
              key={suggestion}
              type="button"
              part="followup-action"
              disabled={isViewer}
              onClick={() => {
                if (!adopted.current.has(suggestionIndex)) {
                  adopted.current.add(suggestionIndex)
                  emitInteraction(onInteraction, {
                    type: "suggestion_adopted",
                    sessionId,
                    assistantEntryId: followup.assistant_entry_id,
                    suggestionIndex,
                  })
                }
                onSuggestion?.(suggestion)
              }}
              className={cn(
                "blade-chat-followup-action group flex items-center gap-2 rounded-xl bg-[hsl(var(--muted)/0.62)] px-3 py-2 text-left text-[13px] disabled:cursor-default disabled:opacity-60",
                suggestionClassName,
              )}
            >
              <span>{suggestion}</span>
              <ArrowRight size={14} className="ml-auto shrink-0" />
            </button>
          ))}
        </section>
      ) : null}
      <ResultFeedback
        followup={followup}
        sessionId={sessionId}
        isViewer={isViewer}
        onInteraction={onInteraction}
        savedFeedback={savedFeedback}
        onFeedbackSaved={onFeedbackSaved}
      />
    </div>
  )
}
