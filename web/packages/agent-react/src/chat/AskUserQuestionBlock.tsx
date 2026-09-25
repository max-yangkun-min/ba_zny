import type { AskUserAnswerData } from "@blade-hq/agent-client"
import { Check, Loader2, MessageSquareMore } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { cn } from "../lib/utils"
import { MarkdownContent } from "./markdown/MarkdownContent"

export type { AskUserAnswerData }

interface OptionItem {
  label: string
  description: string
}

interface QuestionItem {
  question: string
  options: OptionItem[]
  multiSelect?: boolean
}

interface SourceLoopInfo {
  loop_name: string
  description: string
}

const CUSTOM_TEXTAREA_MAX_HEIGHT = 160

// Keep this behavior aligned with agent-react's AskUserQuestionBlock.
function resizeCustomTextarea(textarea: HTMLTextAreaElement) {
  textarea.style.height = "auto"
  textarea.style.height = `${Math.min(textarea.scrollHeight, CUSTOM_TEXTAREA_MAX_HEIGHT)}px`
  textarea.style.overflowY =
    textarea.scrollHeight > CUSTOM_TEXTAREA_MAX_HEIGHT ? "auto" : "hidden"
}

// Keep this hook's name, signature, and behavior aligned with agent-react.
function useAutoResizeTextarea(value: string) {
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    const textarea = textareaRef.current
    if (textarea?.value === value) resizeCustomTextarea(textarea)
  }, [value])

  useEffect(() => {
    const textarea = textareaRef.current
    if (!textarea || typeof ResizeObserver === "undefined") return

    let previousWidth = textarea.clientWidth
    const observer = new ResizeObserver(([entry]) => {
      if (!entry || entry.contentRect.width === previousWidth) return
      previousWidth = entry.contentRect.width
      resizeCustomTextarea(textarea)
    })
    observer.observe(textarea)
    return () => observer.disconnect()
  }, [])

  return textareaRef
}

// Keep this formatter's name, signature, and behavior aligned with agent-react.
function indentAnswerContinuationLines(answer: string) {
  return answer.replaceAll("\n", "\n  ")
}

export interface AskUserQuestionData {
  questions: QuestionItem[]
  source_loop?: SourceLoopInfo | null
}

interface Props {
  data: AskUserQuestionData
  answered: boolean
  toolCallId: string
  sessionStatus: string
  answerData?: AskUserAnswerData | undefined
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
}

export function AskUserQuestionBlock({
  data,
  answered,
  toolCallId,
  sessionStatus,
  answerData,
  onAnswer,
}: Props) {
  // Per-question state: selected option indices or custom text
  const [selections, setSelections] = useState<Map<number, Set<number>>>(new Map())
  const [customTexts, setCustomTexts] = useState<Map<number, string>>(new Map())
  const [usingCustom, setUsingCustom] = useState<Set<number>>(new Set())
  const [note, setNote] = useState("")
  const [submitted, setSubmitted] = useState(false)

  useEffect(() => {
    if (sessionStatus === "failed" || sessionStatus === "interrupted") {
      setSubmitted(false)
    }
  }, [sessionStatus])

  const displayAnswerState = useMemo(() => {
    if (!(answered && answerData)) {
      return {
        selections,
        customTexts,
        usingCustom,
        note,
      }
    }

    const nextSelections = new Map<number, Set<number>>()
    const nextCustomTexts = new Map<number, string>()
    const nextUsingCustom = new Set<number>()

    for (const [questionKey, optionIndexes] of Object.entries(answerData.selections)) {
      nextSelections.set(Number(questionKey), new Set(optionIndexes))
    }

    for (const [questionKey, text] of Object.entries(answerData.custom)) {
      const qIdx = Number(questionKey)
      nextCustomTexts.set(qIdx, text)
      nextUsingCustom.add(qIdx)
    }

    return {
      selections: nextSelections,
      customTexts: nextCustomTexts,
      usingCustom: nextUsingCustom,
      note: answerData.note ?? "",
    }
  }, [answerData, answered, customTexts, note, selections, usingCustom])

  const displaySelections = displayAnswerState.selections
  const displayCustomTexts = displayAnswerState.customTexts
  const displayUsingCustom = displayAnswerState.usingCustom
  const displayNote = displayAnswerState.note

  const toggleOption = (qIdx: number, optIdx: number, multi: boolean) => {
    if (answered || submitted) return
    setSelections((prev) => {
      const next = new Map(prev)
      const current = new Set(next.get(qIdx) ?? [])
      if (multi) {
        if (current.has(optIdx)) current.delete(optIdx)
        else current.add(optIdx)
      } else {
        current.clear()
        current.add(optIdx)
      }
      next.set(qIdx, current)
      return next
    })
    // Clear custom for this question
    setUsingCustom((prev) => {
      const next = new Set(prev)
      next.delete(qIdx)
      return next
    })
  }

  const handleCustomFocus = (qIdx: number) => {
    if (answered || submitted) return
    setSelections((prev) => {
      const next = new Map(prev)
      next.delete(qIdx)
      return next
    })
    setUsingCustom((prev) => new Set(prev).add(qIdx))
  }

  const setCustomText = (qIdx: number, text: string) => {
    if (answered || submitted) return
    setCustomTexts((prev) => new Map(prev).set(qIdx, text))
  }

  const getAnswer = (qIdx: number): string | null => {
    const q = data.questions[qIdx]
    if (usingCustom.has(qIdx)) {
      const text = (customTexts.get(qIdx) ?? "").trim()
      return text || null
    }
    const sel = selections.get(qIdx)
    if (!sel || sel.size === 0) return null
    return [...sel]
      .sort()
      .map((i) => q.options[i].label)
      .join(", ")
  }

  const allAnswered = data.questions.every((_, i) => getAnswer(i) !== null)

  const handleSubmit = () => {
    if (answered || submitted || !allAnswered || !onAnswer) return

    const trimmedNote = note.trim()
    const nextAnswerData: AskUserAnswerData = {
      selections: Object.fromEntries(
        Array.from(selections.entries()).map(([qIdx, optionIndexes]) => [
          qIdx,
          Array.from(optionIndexes).sort((a, b) => a - b),
        ]),
      ) as Record<number, number[]>,
      custom: Object.fromEntries(
        Array.from(usingCustom)
          .map((qIdx) => [qIdx, (customTexts.get(qIdx) ?? "").trim()] as const)
          .filter(([, text]) => text.length > 0),
      ) as Record<number, string>,
      ...(trimmedNote ? { note: trimmedNote } : {}),
    }

    const parts = data.questions.map(
      (q, i) => `- ${q.question} -> ${indentAnswerContinuationLines(getAnswer(i) ?? "")}`,
    )
    const text = [
      `关于需要确认的问题，用户的回答如下：\n${parts.join("\n")}`,
      trimmedNote ? `补充说明：${indentAnswerContinuationLines(trimmedNote)}` : "",
    ]
      .filter(Boolean)
      .join("\n")
    setSubmitted(true)
    onAnswer(text, toolCallId, nextAnswerData)
  }

  return (
    <div
      part="ask-card"
      className={cn(
        "ask-user-question blade-chat-ask-card ml-4 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]",
        answered
          ? "max-w-2xl space-y-3 p-3 text-xs text-[hsl(var(--muted-foreground))] opacity-80"
          : "max-w-lg space-y-5 p-4 text-sm",
      )}
    >
      {data.source_loop?.description && (
        <div className="rounded-lg bg-[hsl(var(--muted)/0.35)] px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">
          子智能体「{data.source_loop.description}」在等待你的回答
        </div>
      )}
      {data.questions.map((q, qIdx) => (
        <QuestionCard
          key={q.question}
          question={q}
          qIdx={qIdx}
          answered={answered}
          selected={displaySelections.get(qIdx) ?? new Set()}
          isCustom={displayUsingCustom.has(qIdx)}
          customText={displayCustomTexts.get(qIdx) ?? ""}
          onToggle={toggleOption}
          onCustomFocus={handleCustomFocus}
          onCustomChange={setCustomText}
        />
      ))}

      <NoteField
        answered={answered}
        submitted={submitted}
        note={displayNote}
        onChange={setNote}
      />

      {!answered && !submitted && onAnswer && (
        <button
          type="button"
          onClick={handleSubmit}
          disabled={!allAnswered}
          className="w-full rounded-lg bg-[hsl(var(--primary))] px-4 py-2 text-xs font-semibold text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {allAnswered ? "确认" : "请先选择一个选项"}
        </button>
      )}

      {submitted && !answered && (
        <button
          type="button"
          disabled
          className="flex w-full items-center justify-center gap-2 rounded-lg bg-[hsl(var(--primary))] px-4 py-2 text-xs font-semibold text-[hsl(var(--primary-foreground))] opacity-80"
        >
          <Loader2 size={14} className="animate-spin" />
          确认中
        </button>
      )}
    </div>
  )
}

function QuestionCard({
  question,
  qIdx,
  answered,
  selected,
  isCustom,
  customText,
  onToggle,
  onCustomFocus,
  onCustomChange,
}: {
  question: QuestionItem
  qIdx: number
  answered: boolean
  selected: Set<number>
  isCustom: boolean
  customText: string
  onToggle: (qIdx: number, optIdx: number, multi: boolean) => void
  onCustomFocus: (qIdx: number) => void
  onCustomChange: (qIdx: number, text: string) => void
}) {
  const multi = question.multiSelect ?? false
  const customTextareaRef = useAutoResizeTextarea(customText)

  return (
    <div>
      <div className={cn("flex items-start gap-2", answered ? "mb-2" : "mb-3")}>
        <MessageSquareMore
          size={answered ? 12 : 13}
          className="mt-0.5 shrink-0 text-[hsl(var(--primary))]"
        />
        <div
          className={cn(
            "min-w-0 flex-1 font-medium text-[hsl(var(--foreground))]",
            answered ? "text-xs" : "text-sm",
          )}
        >
          <MarkdownContent
            className={cn(
              "prose prose-sm prose-invert max-w-none [&_li>p]:inline [&_ol]:my-1 [&_p]:my-1 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_ul]:my-1",
              answered ? "text-xs" : "text-sm",
            )}
            controls={{ code: true }}
          >
            {question.question}
          </MarkdownContent>
        </div>
      </div>

      <div className={cn("flex flex-col pl-5", answered ? "gap-1" : "gap-1.5")}>
        {question.options.map((opt, optIdx) => {
          const isSel = selected.has(optIdx)
          return (
            <button
              key={opt.label}
              type="button"
              disabled={answered}
              onClick={() => onToggle(qIdx, optIdx, multi)}
              part="ask-option"
              className={cn(
                "blade-chat-ask-option flex items-start gap-2.5 rounded-lg border text-left transition-colors",
                answered ? "px-2.5 py-1.5" : "px-3 py-2.5",
                isSel && !answered
                  ? "border-[hsl(var(--primary)/0.8)] bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                  : isSel
                    ? "border-[hsl(var(--primary)/0.45)] bg-[hsl(var(--primary)/0.08)] text-[hsl(var(--foreground))]"
                    : "border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.2)]",
                !answered && !isSel && "hover:border-[hsl(var(--ring)/0.4)] hover:bg-[hsl(var(--accent))]",
                answered && "cursor-default",
                answered && !isSel && "text-[hsl(var(--muted-foreground))]",
              )}
            >
              {multi && (
                <div
                  className={cn(
                    "mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors",
                    isSel && !answered
                      ? "border-[hsl(var(--primary-foreground)/0.6)] bg-[hsl(var(--primary-foreground)/0.2)]"
                      : isSel
                        ? "border-[hsl(var(--primary)/0.45)] bg-[hsl(var(--primary)/0.12)]"
                      : "border-[hsl(var(--border))]",
                  )}
                >
                  {isSel && (
                    <Check
                      size={10}
                      className={
                        answered
                          ? "text-[hsl(var(--primary))]"
                          : "text-[hsl(var(--primary-foreground))]"
                      }
                    />
                  )}
                </div>
              )}
              <div className="min-w-0">
                <div className={cn("font-medium", answered ? "text-xs" : "text-[13px]")}>
                  {opt.label}
                </div>
                {opt.description && (
                  <div
                    className={cn(
                      "mt-0.5",
                      answered ? "text-[11px]" : "text-xs",
                      isSel && !answered ? "opacity-80" : "text-[hsl(var(--muted-foreground))]",
                    )}
                  >
                    {opt.description}
                  </div>
                )}
              </div>
            </button>
          )
        })}

        {/* "Other" multiline input */}
        {answered && !isCustom ? null : (
          <div
            className={cn(
              "flex items-start gap-2 rounded-lg border transition-colors focus-within:ring-2 focus-within:ring-[hsl(var(--ring)/0.35)]",
              answered ? "px-2.5 py-1.5" : "px-3 py-2.5",
              isCustom
                ? "border-[hsl(var(--ring)/0.6)] bg-[hsl(var(--accent))]"
                : "border-[hsl(var(--border))] hover:border-[hsl(var(--ring)/0.3)] hover:bg-[hsl(var(--accent))]",
              answered && "cursor-default",
            )}
          >
            <span className="shrink-0 pt-1 text-xs text-[hsl(var(--muted-foreground))]">
              其他：
            </span>
            <textarea
              ref={customTextareaRef}
              rows={2}
              value={customText}
              readOnly={answered}
              onChange={(e) => onCustomChange(qIdx, e.target.value)}
              onFocus={() => onCustomFocus(qIdx)}
              aria-label="自定义回答"
              placeholder="输入你的答案..."
              className={cn(
                "min-h-10 min-w-0 flex-1 resize-none bg-transparent leading-5 text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground)/0.5)]",
                answered ? "text-xs" : "text-sm",
              )}
            />
          </div>
        )}
      </div>
    </div>
  )
}

function NoteField({
  answered,
  submitted,
  note,
  onChange,
}: {
  answered: boolean
  submitted: boolean
  note: string
  onChange: (text: string) => void
}) {
  const textareaRef = useAutoResizeTextarea(note)
  const readOnly = answered || submitted
  if (answered && !note.trim()) return null

  return (
    <label
      className={cn(
        "block rounded-lg border transition-colors focus-within:ring-2 focus-within:ring-[hsl(var(--ring)/0.35)]",
        answered ? "px-2.5 py-1.5" : "px-3 py-2.5",
        note.trim()
          ? "border-[hsl(var(--ring)/0.6)] bg-[hsl(var(--accent))]"
          : "border-[hsl(var(--border))] hover:border-[hsl(var(--ring)/0.3)] hover:bg-[hsl(var(--accent))]",
        readOnly && "cursor-default",
      )}
    >
      <span className="mb-1.5 block text-xs text-[hsl(var(--muted-foreground))]">
        补充说明（可选）
      </span>
      <textarea
        ref={textareaRef}
        rows={2}
        value={note}
        readOnly={readOnly}
        onChange={(event) => {
          if (readOnly) return
          onChange(event.target.value)
        }}
        aria-label="补充说明"
        placeholder="选完还可以再讲两句，空着就当没有"
        className={cn(
          "min-h-10 w-full resize-none bg-transparent leading-5 text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground)/0.5)]",
          answered ? "text-xs" : "text-sm",
        )}
      />
    </label>
  )
}

export function parseAskUserQuestion(
  toolResult: string | null | undefined,
): AskUserQuestionData | null {
  if (!toolResult) return null
  try {
    const parsed = JSON.parse(toolResult)
    let questions = parsed?.questions
    // 容错：LLM 偶尔将 questions 输出为 JSON 字符串而非数组
    if (typeof questions === "string") {
      try {
        questions = JSON.parse(questions)
      } catch {
        return null
      }
    }
    if (Array.isArray(questions) && questions.length > 0) {
      const normalized = questions.map(normalizeQuestionItem)
      if (normalized.every((question): question is QuestionItem => question !== null)) {
        return { ...parsed, questions: normalized } as AskUserQuestionData
      }
    }
  } catch {
    // not JSON
  }
  return null
}

export interface AskUserQuestionError {
  message: string
  detail: string | null
}

/**
 * Keep this parser synchronized with agent-react/AskUserQuestionBlock.tsx.
 * The built-in Web cannot import agent-react, and this is not a public SDK protocol API.
 */
export function parseAskUserQuestionError(
  toolResult: string | null | undefined,
): AskUserQuestionError | null {
  if (!toolResult) return null
  try {
    const parsed = JSON.parse(toolResult) as {
      error?: unknown
      error_code?: unknown
      message?: unknown
    }
    let detail: string | null = null
    if (typeof parsed.error === "string") detail = parsed.error
    if (parsed.error && typeof parsed.error === "object") {
      const message = (parsed.error as { message?: unknown }).message
      if (typeof message === "string") detail = message
    }
    if (!detail && typeof parsed.message === "string") detail = parsed.message
    if (!detail) return null
    return {
      message:
        parsed.error_code === "invalid_questions"
          ? "提问内容不完整，当前没有等待你回答。请让智能体重新提问。"
          : "这次提问没有成功，当前没有等待你回答。请让智能体重新提问。",
      detail,
    }
  } catch {
    return null
  }
}

function normalizeQuestionItem(value: unknown): QuestionItem | null {
  if (!value || typeof value !== "object") return null
  const item = value as {
    question?: unknown
    options?: unknown
    multiSelect?: unknown
    multi_select?: unknown
  }
  if (typeof item.question !== "string" || !Array.isArray(item.options)) return null
  const options = item.options.map(normalizeOptionItem)
  if (!options.every((option): option is OptionItem => option !== null)) return null
  return {
    question: item.question,
    options,
    multiSelect: item.multiSelect === true || item.multi_select === true,
  }
}

function normalizeOptionItem(value: unknown): OptionItem | null {
  if (typeof value === "string") return { label: value, description: "" }
  if (!value || typeof value !== "object") return null
  const option = value as { label?: unknown; description?: unknown }
  if (typeof option.label !== "string") return null
  return {
    label: option.label,
    description: typeof option.description === "string" ? option.description : "",
  }
}
