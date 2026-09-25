import { ArrowRight, Sparkles } from "lucide-react"
import type { ResultFeedback as SavedResultFeedback } from "@blade-hq/agent-client/internal"
import type { PostChatFollowup } from "@blade-hq/agent-client/internal"
import { useEffect, useRef } from "react"
import { useFollowupInteraction } from "./followup-interaction"
import { useComposerBridge } from "./runtime/environment"
import { FinalArtifactCards } from "./FinalArtifactCards"
import { ResultFeedback } from "./ResultFeedback"

interface Props {
  sessionId: string
  followup: PostChatFollowup | null
  isViewer: boolean
  savedFeedback?: SavedResultFeedback
  onFeedbackSaved?: (feedback: SavedResultFeedback) => void
}

// 追问建议会在主回复结束后异步到达；这里故意不提供 loading 占位，
// 等结果真正到达时再显示卡片，避免完成的回复又像重新开始生成。
export function PostChatFollowupBlock({
  sessionId,
  followup,
  isViewer,
  savedFeedback,
  onFeedbackSaved,
}: Props) {
  const composer = useComposerBridge(sessionId)
  const emit = useFollowupInteraction()
  const reportedSuggestions = useRef(false)
  const adopted = useRef(new Set<number>())
  const artifacts = followup?.final_artifacts ?? []
  const assistantEntryId = followup?.assistant_entry_id ?? ""
  const suggestionCount = followup?.suggestions.length ?? 0

  useEffect(() => {
    if (reportedSuggestions.current || suggestionCount === 0) return
    reportedSuggestions.current = true
    emit({ type: "suggestions_shown", sessionId, assistantEntryId, count: suggestionCount })
  }, [assistantEntryId, emit, sessionId, suggestionCount])

  if (
    !followup ||
    (!followup.recaption &&
      followup.suggestions.length === 0 &&
      artifacts.length === 0 &&
      !followup.feedback_eligible)
  )
    return null

  return (
    <div part="followup" className="blade-chat-followup flex w-fit max-w-full flex-col gap-4 rounded-xl border border-[hsl(var(--border)/0.75)] bg-[hsl(var(--muted)/0.28)] px-3 py-3 sm:min-w-[340px] sm:max-w-[680px]">
      {followup.recaption ? (
        <section aria-label="本轮小结" className="flex flex-col gap-2">
          <div className="mb-1 flex items-center gap-1.5 text-xs font-medium text-[hsl(var(--muted-foreground))]">
            <Sparkles size={14} aria-hidden="true" />
            本轮小结
          </div>
          <p className="text-[13px] leading-5 text-[hsl(var(--foreground)/0.9)]">
            {followup.recaption}
          </p>
          {artifacts.length > 0 ? (
            <FinalArtifactCards
              artifacts={artifacts}
              sessionId={sessionId}
              assistantEntryId={assistantEntryId}
            />
          ) : null}
        </section>
      ) : null}
      {!followup.recaption && artifacts.length > 0 ? (
        <section aria-label="本轮小结">
          <FinalArtifactCards
            artifacts={artifacts}
            sessionId={sessionId}
            assistantEntryId={assistantEntryId}
          />
        </section>
      ) : null}
      {followup.suggestions.length > 0 ? (
        <section className="flex flex-col items-start gap-1.5" aria-label="下一步建议">
          <div className="text-xs font-medium text-[hsl(var(--muted-foreground))]">下一步可以</div>
          {/*
            grid + w-fit：列宽取最长那条建议，每个 chip 拉伸到同一宽度。chip 各自
            自适应时右边缘参差，箭头竖排对不齐；等宽后箭头 ml-auto 就整齐了，同时
            仍然不会撑满整个聊天区。
          */}
          <div className="grid w-fit max-w-full gap-1.5 sm:max-w-[680px]">
            {followup.suggestions.map((suggestion, suggestionIndex) => (
              <button
                key={suggestion}
                type="button"
                disabled={isViewer}
                onClick={() => {
                  if (!adopted.current.has(suggestionIndex)) {
                    adopted.current.add(suggestionIndex)
                    emit({ type: "suggestion_adopted", sessionId, assistantEntryId, suggestionIndex })
                  }
                  composer.appendText(suggestion, true)
                }}
                part="followup-action"
                className="blade-chat-followup-action group flex w-full items-center gap-2.5 rounded-[14px] bg-[hsl(var(--muted)/0.62)] px-3.5 py-2 text-left text-[13px] font-normal leading-5 text-[hsl(var(--foreground)/0.92)] transition-colors hover:bg-[hsl(var(--muted)/0.88)] disabled:cursor-default disabled:opacity-60"
              >
                <span className="min-w-0">{suggestion}</span>
                <ArrowRight
                  size={14}
                  strokeWidth={1.75}
                  className="ml-auto shrink-0 text-[hsl(var(--muted-foreground))] transition-transform group-hover:translate-x-0.5"
                  aria-hidden="true"
                />
              </button>
            ))}
          </div>
        </section>
      ) : null}
      <ResultFeedback
        sessionId={sessionId}
        followup={followup}
        isViewer={isViewer}
        savedFeedback={savedFeedback}
        onSaved={onFeedbackSaved}
      />
    </div>
  )
}
