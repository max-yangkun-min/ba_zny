import { formatAskUserAnswer } from "@blade-hq/agent-client"
import type { AskUserAnswerData, AskUserQuestionData } from "@blade-hq/agent-client"
import { Loader2, MessageSquareMore } from "lucide-react"
import { useEffect, useMemo, useState, type FormEvent } from "react"
import {
  Questionnaire, QuestionnaireActions, QuestionnaireChoice, QuestionnaireChoiceDescription,
  QuestionnaireChoices, QuestionnaireError, QuestionnaireInput, QuestionnaireItem,
  QuestionnaireNext, QuestionnairePrevious, QuestionnaireProgress, QuestionnaireSubmit, QuestionnaireTitle,
} from "@blade-hq/ui/components/questionnaire"
import { MarkdownContent } from "./markdown/MarkdownContent"

export type { AskUserAnswerData, AskUserQuestionData }

interface Props {
  data: AskUserQuestionData
  answered: boolean
  toolCallId: string
  sessionStatus: string
  answerData?: AskUserAnswerData | undefined
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
}

export function QuestionnaireQuestionBlock({ data, answered, toolCallId, sessionStatus, answerData, onAnswer }: Props) {
  const [submitted, setSubmitted] = useState(false)
  const [draftAnswer, setDraftAnswer] = useState<AskUserAnswerData>()
  const [note, setNote] = useState("")
  const [item, setItem] = useState("0")
  const items = useMemo(() => data.questions.map((question, index) => ({
    name: String(index), required: true,
    choices: question.options.map((_, optionIndex) => ({ value: String(optionIndex) })),
  })), [data.questions])

  useEffect(() => {
    if (sessionStatus === "failed" || sessionStatus === "interrupted") setSubmitted(false)
  }, [sessionStatus])

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (answered || submitted || !onAnswer) return
    const form = event.currentTarget
    const next: AskUserAnswerData = { selections: {}, custom: {}, ...(note.trim() ? { note: note.trim() } : {}) }
    for (const [index] of data.questions.entries()) {
      const fieldset = form.querySelector<HTMLFieldSetElement>(`[data-question-index="${index}"]`)
      const custom = fieldset?.querySelector<HTMLInputElement | HTMLTextAreaElement>('[data-slot="questionnaire-input"]')
      if (custom?.name && custom.value.trim()) next.custom[index] = custom.value.trim()
      else {
        const selected = [...(fieldset?.querySelectorAll<HTMLInputElement>('input[data-slot="questionnaire-choice-input"]:checked') ?? [])]
          .map(input => Number(input.value)).sort((a, b) => a - b)
        if (selected.length) next.selections[index] = selected
      }
    }
    setDraftAnswer(next)
    setSubmitted(true)
    onAnswer(formatAskUserAnswer(data, next), toolCallId, next)
  }

  if (answered) {
    const saved = answerData ?? draftAnswer
    return <div part="ask-card" className="ask-user-question blade-chat-ask-card ask-user-question-summary ml-4 max-w-2xl rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 text-sm">
      <dl className="space-y-3">
        {data.questions.map((question, index) => {
          const selected = saved?.custom[index] ?? saved?.selections[index]?.map(option => question.options[option]?.label).filter(Boolean).join("、")
          return <div key={`${toolCallId}:${index}`} className="space-y-1">
            <dt className="text-xs text-[hsl(var(--muted-foreground))]">{question.question}</dt>
            <dd className="m-0 whitespace-pre-wrap font-medium text-[hsl(var(--foreground))]">{selected || "未作答"}</dd>
          </div>
        })}
      </dl>
      {saved?.note && <p aria-label="补充说明" className="mt-3 whitespace-pre-wrap border-t border-[hsl(var(--border))] pt-3 text-xs text-[hsl(var(--muted-foreground))]">{saved.note}</p>}
    </div>
  }

  return <div part="ask-card" className="ask-user-question blade-chat-ask-card ml-4 max-w-lg rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 text-sm">
    {data.source_loop?.description && <p className="mb-4 text-xs text-[hsl(var(--muted-foreground))]">{data.source_loop.description} 想和你确认一件事</p>}
    <fieldset disabled={submitted || !onAnswer} className="m-0 min-w-0 border-0 p-0">
      <Questionnaire items={items} item={item} onItemChange={setItem} onSubmit={handleSubmit}>
        <QuestionnaireProgress aria-label="问题进度" render={(props, state) => <div {...props} aria-valuetext={`第 ${state.current} 题，共 ${state.total} 题`}>第 {state.current} / {state.total} 题</div>} />
        {data.questions.map((question, index) => <QuestionnaireItem key={`${toolCallId}:${index}`} data-question-index={index} name={String(index)} multiple={question.multiSelect} required>
          <QuestionnaireTitle className="mb-0 flex items-start gap-2 text-[hsl(var(--foreground))]">
            <MessageSquareMore size={16} className="mt-0.5 shrink-0 text-[hsl(var(--primary))]" aria-hidden="true" />
            <MarkdownContent className="min-w-0 flex-1 [&_p]:my-0" controls={{ code: true }}>{question.question}</MarkdownContent>
          </QuestionnaireTitle>
          <QuestionnaireChoices>
            {question.options.map((option, optionIndex) => <QuestionnaireChoice key={optionIndex} value={String(optionIndex)} className="blade-chat-ask-option">
              <span className="font-medium">{option.label}</span>
              {option.description && <QuestionnaireChoiceDescription>{option.description}</QuestionnaireChoiceDescription>}
            </QuestionnaireChoice>)}
            <QuestionnaireInput aria-label="自定义回答" placeholder="其他想法？在这里补充" render={<textarea rows={2} />} className="h-auto min-h-16 resize-y py-2.5 leading-6" />
          </QuestionnaireChoices>
          <QuestionnaireError>请选择一个选项，或填写自己的回答。</QuestionnaireError>
        </QuestionnaireItem>)}
        <label hidden={item !== String(data.questions.length - 1)} className="block space-y-2 text-xs text-[hsl(var(--muted-foreground))]">
          <span>补充说明（可选）</span>
          <textarea aria-label="补充说明" rows={2} value={note} onChange={event => setNote(event.target.value)} placeholder="还有需要助手注意的吗？" className="w-full resize-y rounded-lg border border-[hsl(var(--border))] bg-transparent px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring)/0.35)]" />
        </label>
        <QuestionnaireActions>
          <QuestionnairePrevious>上一题</QuestionnairePrevious>
          <QuestionnaireNext render={(props, state) => <button {...props} disabled={state.status !== "answered"}>下一题</button>} />
          <QuestionnaireSubmit render={(props, state) => <button {...props} disabled={submitted || state.status !== "answered"}>{submitted ? <><Loader2 size={14} className="animate-spin" aria-hidden="true" />正在提交…</> : "确认提交"}</button>} />
        </QuestionnaireActions>
      </Questionnaire>
    </fieldset>
  </div>
}
