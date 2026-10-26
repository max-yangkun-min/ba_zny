import type { AskUserAnswerData } from "../session/state"

export interface AskUserQuestionOption {
  label: string
  description: string
}

export interface AskUserQuestionItem {
  question: string
  options: AskUserQuestionOption[]
  multiSelect?: boolean
}

export interface AskUserQuestionData {
  questions: AskUserQuestionItem[]
  source_loop?: { loop_name: string; description: string } | null
}

/** Normalize the question payload returned by AskUserQuestion or stored in its arguments. */
export function parseAskUserQuestion(
  toolResult: string | null | undefined,
): AskUserQuestionData | null {
  if (!toolResult) return null
  try {
    const parsed = JSON.parse(toolResult)
    let questions = parsed?.questions
    if (typeof questions === "string") {
      try {
        questions = JSON.parse(questions)
      } catch {
        return null
      }
    }
    if (Array.isArray(questions) && questions.length > 0) {
      const normalized = questions.map(normalizeQuestionItem)
      if (normalized.every((question): question is AskUserQuestionItem => question !== null)) {
        return { ...parsed, questions: normalized } as AskUserQuestionData
      }
    }
  } catch {
  }
  return null
}

/** Build the user message accompanying a structured AskUserQuestion answer. */
export function formatAskUserAnswer(data: AskUserQuestionData, answer: AskUserAnswerData): string {
  const parts = data.questions.map((question, index) => {
    const text = typeof answer.custom[index] === "string"
      ? answer.custom[index].trim()
      : [...(answer.selections[index] ?? [])]
        .sort((a, b) => a - b)
        .map(optionIndex => question.options[optionIndex].label)
        .join(", ")
    return `- ${question.question} -> ${indentAnswerContinuationLines(text)}`
  })
  const note = answer.note?.trim() ?? ""
  return [
    `关于需要确认的问题，用户的回答如下：\n${parts.join("\n")}`,
    note ? `补充说明：${indentAnswerContinuationLines(note)}` : "",
  ].filter(Boolean).join("\n")
}

function indentAnswerContinuationLines(answer: string) {
  return answer.replaceAll("\n", "\n  ")
}

function normalizeQuestionItem(value: unknown): AskUserQuestionItem | null {
  if (!value || typeof value !== "object") return null
  const item = value as {
    question?: unknown
    options?: unknown
    multiSelect?: unknown
    multi_select?: unknown
  }
  if (typeof item.question !== "string" || !Array.isArray(item.options)) return null
  const options = item.options.map(normalizeOptionItem)
  if (!options.every((option): option is AskUserQuestionOption => option !== null)) return null
  return {
    question: item.question,
    options,
    multiSelect: item.multiSelect === true || item.multi_select === true,
  }
}

function normalizeOptionItem(value: unknown): AskUserQuestionOption | null {
  if (typeof value === "string") return { label: value, description: "" }
  if (!value || typeof value !== "object") return null
  const option = value as { label?: unknown; description?: unknown }
  if (typeof option.label !== "string") return null
  return {
    label: option.label,
    description: typeof option.description === "string" ? option.description : "",
  }
}
