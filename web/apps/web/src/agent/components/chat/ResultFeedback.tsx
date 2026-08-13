import type {
  PostChatFollowup,
  ResultFeedback as SavedResultFeedback,
  ResultFeedbackReason,
} from "@blade-hq/agent-client"
import { useCallback, useEffect, useRef, useState } from "react"
import { useBladeClient } from "../../provider"
import { trackEvent, trackSessionEventOnce } from "../../lib/analytics"

const REASONS: Array<{ value: ResultFeedbackReason; label: string }> = [
  { value: "not_solved", label: "没解决问题" },
  { value: "inaccurate", label: "内容不准确" },
  { value: "incomplete", label: "内容不完整" },
  { value: "needs_major_changes", label: "需要大量修改" },
  { value: "too_slow", label: "太慢" },
  { value: "other", label: "其他" },
]

function reasonLabel(reason: ResultFeedbackReason | null): string | null {
  return REASONS.find((item) => item.value === reason)?.label ?? null
}

export function HistoricalResultFeedback({ feedback }: { feedback: SavedResultFeedback }) {
  const label = reasonLabel(feedback.reason)
  return (
    <section
      aria-label="历史结果反馈"
      className="w-fit max-w-full rounded-lg border border-[hsl(var(--border)/0.7)] bg-[hsl(var(--muted)/0.2)] px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]"
    >
      <span>你对此轮结果的评价：{feedback.helpful ? "有帮助" : "没帮助"}</span>
      {label ? <span> · {label}</span> : null}
    </section>
  )
}

export function ResultFeedback({
  sessionId,
  followup,
  isViewer,
  savedFeedback,
  onSaved,
}: {
  sessionId: string
  followup: PostChatFollowup
  isViewer: boolean
  savedFeedback?: SavedResultFeedback
  onSaved?: (feedback: SavedResultFeedback) => void
}) {
  const client = useBladeClient()
  const [saved, setSaved] = useState<SavedResultFeedback | null>(savedFeedback ?? null)
  const [selectedHelpful, setSelectedHelpful] = useState<boolean | null>(
    savedFeedback?.helpful ?? null,
  )
  const [selectedReason, setSelectedReason] = useState<ResultFeedbackReason | null>(
    savedFeedback?.reason ?? null,
  )
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState(false)
  const latestChoice = useRef<{
    helpful: boolean
    reason: ResultFeedbackReason | null
  } | null>(null)
  const eligible = followup.feedback_eligible === true

  useEffect(() => {
    if (!eligible || isViewer) return
    trackSessionEventOnce(
      `result-feedback-shown:${sessionId}:${followup.assistant_entry_id}`,
      "result_feedback_shown",
      sessionId,
      { assistant_entry_id: followup.assistant_entry_id },
    )
  }, [eligible, followup.assistant_entry_id, isViewer, sessionId])

  useEffect(() => {
    if (!savedFeedback || latestChoice.current) return
    setSaved(savedFeedback)
    setSelectedHelpful(savedFeedback.helpful)
    setSelectedReason(savedFeedback.reason)
  }, [savedFeedback])

  const submit = useCallback(
    async (helpful: boolean, reason: ResultFeedbackReason | null) => {
      const choice = { helpful, reason }
      latestChoice.current = choice
      setSelectedHelpful(helpful)
      setSelectedReason(reason)
      setSaving(true)
      setSaveError(false)
      try {
        const result = await client.sessions.putResultFeedback(
          sessionId,
          followup.assistant_entry_id,
          { helpful, reason },
        )
        if (latestChoice.current !== choice) return
        setSaved(result)
        onSaved?.(result)
        // Every successful upsert is an event whose value is the Server's current
        // record. Consumers can select the latest feedback_updated_at per result.
        trackEvent("result_feedback_submitted", {
          surface: result.surface,
          session_id: result.session_id,
          ...(result.project_id == null ? {} : { project_id: result.project_id }),
          assistant_entry_id: result.assistant_entry_id,
          helpful: result.helpful,
          ...(result.reason ? { reason: result.reason } : {}),
          feedback_updated_at: result.updated_at,
        })
      } catch {
        if (latestChoice.current === choice) setSaveError(true)
      } finally {
        if (latestChoice.current === choice) setSaving(false)
      }
    },
    [client, followup.assistant_entry_id, onSaved, sessionId],
  )

  if (!eligible || isViewer) return null

  return (
    <section
      aria-label="结果反馈"
      className="flex flex-col gap-2 border-t border-[hsl(var(--border)/0.7)] pt-3"
    >
      <div className="text-xs font-medium text-[hsl(var(--muted-foreground))]">
        目前的整体结果有帮助吗？
      </div>
      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          aria-pressed={selectedHelpful === true}
          disabled={saving}
          onClick={() => void submit(true, null)}
          className="rounded-lg border border-[hsl(var(--border))] px-2.5 py-1.5 text-xs aria-pressed:border-[hsl(var(--primary)/0.55)] aria-pressed:bg-[hsl(var(--primary)/0.1)] disabled:opacity-60"
        >
          有帮助
        </button>
        <button
          type="button"
          aria-pressed={selectedHelpful === false}
          disabled={saving}
          onClick={() => void submit(false, selectedReason)}
          className="rounded-lg border border-[hsl(var(--border))] px-2.5 py-1.5 text-xs aria-pressed:border-[hsl(var(--primary)/0.55)] aria-pressed:bg-[hsl(var(--primary)/0.1)] disabled:opacity-60"
        >
          没帮助
        </button>
      </div>
      {selectedHelpful === false ? (
        <div className="flex max-w-[520px] flex-wrap gap-1.5" aria-label="没帮助的主要原因">
          {REASONS.map((reason) => (
            <button
              key={reason.value}
              type="button"
              aria-pressed={selectedReason === reason.value}
              disabled={saving}
              onClick={() => void submit(false, reason.value)}
              className="rounded-full bg-[hsl(var(--muted)/0.62)] px-2.5 py-1 text-[11px] aria-pressed:bg-[hsl(var(--primary)/0.14)] aria-pressed:text-[hsl(var(--primary))] disabled:opacity-60"
            >
              {reason.label}
            </button>
          ))}
        </div>
      ) : null}
      {saveError ? (
        <div className="flex items-center gap-2 text-xs text-[hsl(var(--destructive))]">
          <span>反馈暂未保存，可重试</span>
          <button
            type="button"
            className="underline underline-offset-2"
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
