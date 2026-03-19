import type { AgentToolResult, ExtensionFactory, ToolDefinition } from "./pi-shim.js"

const OTHER_OPTION = "其他（自由输入）"
const DONE_OPTION = "✓ 完成选择"
const UNANSWERED = "（未回答）"

interface QuestionOption {
  label: string
  description: string
}

interface Question {
  question: string
  header: string
  multiSelect: boolean
  options: QuestionOption[]
}

interface AskUserQuestionInput {
  questions: Question[]
}

interface AskUserQuestionOptions {
  inputHandler?: (questions: Question[]) => Promise<string[]>
}

interface QuestionUiContext {
  hasUI: boolean
  ui: {
    select(title: string, options: string[], opts?: unknown): Promise<string | undefined>
    input(title: string, placeholder?: string, opts?: unknown): Promise<string | undefined>
  }
}

const askUserQuestionParameters = {
  type: "object",
  properties: {
    questions: {
      type: "array",
      minItems: 1,
      maxItems: 4,
      items: {
        type: "object",
        properties: {
          question: {
            type: "string",
            description: "完整问题，应清晰并以 '?' 结尾",
          },
          header: {
            type: "string",
            description: "简短标签（最多 12 字符）",
            maxLength: 12,
          },
          multiSelect: {
            type: "boolean",
            description: "是否允许多选",
          },
          options: {
            type: "array",
            minItems: 2,
            maxItems: 4,
            items: {
              type: "object",
              properties: {
                label: {
                  type: "string",
                  description: "显示文本（1-5 个词）",
                },
                description: {
                  type: "string",
                  description: "选项含义说明",
                },
              },
              required: ["label", "description"],
              additionalProperties: false,
            },
          },
        },
        required: ["question", "header", "multiSelect", "options"],
        additionalProperties: false,
      },
    },
  },
  required: ["questions"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"]

export function createAskUserQuestionExtension(
  options: AskUserQuestionOptions = {},
): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: "askUserQuestion",
      label: "向用户提问",
      description:
        "向用户提出结构化问题并阻塞等待回答。支持单选、多选与自由输入，" +
        "每次调用可包含 1-4 个问题，每个问题 2-4 个选项。",
      parameters: askUserQuestionParameters,
      async execute(
        _toolCallId,
        rawParams,
        _signal,
        _onUpdate,
        ctx,
      ): Promise<AgentToolResult<unknown>> {
        const params = rawParams as AskUserQuestionInput

        if (options.inputHandler) {
          const answers = await options.inputHandler(params.questions)
          return {
            content: [
              {
                type: "text",
                text: params.questions
                  .map((question, index) =>
                    formatAnswer(question.question, answers[index] ?? UNANSWERED),
                  )
                  .join("\n\n"),
              },
            ],
            details: {},
          }
        }

        if (!ctx.hasUI) {
          return {
            content: [
              {
                type: "text",
                text: "[错误] 当前运行模式不支持交互式提问（无 UI）。请自行做出合理选择并继续。",
              },
            ],
            details: {},
          }
        }
        const answers: string[] = []

        for (const question of params.questions) {
          const answer = question.multiSelect
            ? await askMultiSelectQuestion(question, ctx)
            : await askSingleSelectQuestion(question, ctx)
          answers.push(formatAnswer(question.question, answer))
        }

        return {
          content: [{ type: "text", text: answers.join("\n\n") }],
          details: {},
        }
      },
    })
  }
}

function formatAnswer(question: string, answer: string): string {
  return `> ${question}\n${answer}`
}

function renderIndexedOption(option: QuestionOption, index: number): string {
  return `${index + 1}. ${option.label} — ${option.description}`
}

function renderSelectableOption(option: QuestionOption, index: number, selected: boolean): string {
  const marker = selected ? "[✓]" : "[ ]"
  return `${marker} ${renderIndexedOption(option, index)}`
}

function resolveOptionIndex(selectedText: string, options: QuestionOption[]): number | undefined {
  for (const [index] of options.entries()) {
    if (
      selectedText.startsWith(`${index + 1}. `) ||
      selectedText.startsWith(`[ ] ${index + 1}. `) ||
      selectedText.startsWith(`[✓] ${index + 1}. `)
    ) {
      return index
    }
  }
  return undefined
}

async function askSingleSelectQuestion(q: Question, ctx: QuestionUiContext): Promise<string> {
  const displayOptions = q.options.map((option, index) => renderIndexedOption(option, index))
  const selected = await ctx.ui.select(q.question, [...displayOptions, OTHER_OPTION])

  if (selected === undefined) return UNANSWERED
  if (selected === OTHER_OPTION) return askFreeInput(q.question, ctx)

  const selectedIndex = resolveOptionIndex(selected, q.options)
  return selectedIndex === undefined ? UNANSWERED : q.options[selectedIndex].label
}

async function askMultiSelectQuestion(q: Question, ctx: QuestionUiContext): Promise<string> {
  const selectedIndexes = new Set<number>()
  const selectedAnswers: string[] = []

  while (true) {
    const displayOptions = q.options.map((option, index) =>
      renderSelectableOption(option, index, selectedIndexes.has(index)),
    )
    const selected = await ctx.ui.select(q.question, [...displayOptions, OTHER_OPTION, DONE_OPTION])

    if (selected === undefined || selected === DONE_OPTION) {
      break
    }

    if (selected === OTHER_OPTION) {
      const freeInput = await askFreeInput(q.question, ctx)
      if (freeInput !== UNANSWERED) {
        selectedAnswers.push(freeInput)
      }
      continue
    }

    const selectedIndex = resolveOptionIndex(selected, q.options)
    if (selectedIndex === undefined) continue

    if (selectedIndexes.has(selectedIndex)) {
      selectedIndexes.delete(selectedIndex)
      const label = q.options[selectedIndex].label
      const idx = selectedAnswers.indexOf(label)
      if (idx >= 0) selectedAnswers.splice(idx, 1)
    } else {
      selectedIndexes.add(selectedIndex)
      selectedAnswers.push(q.options[selectedIndex].label)
    }
  }

  return selectedAnswers.length > 0 ? selectedAnswers.join("\n") : UNANSWERED
}

async function askFreeInput(question: string, ctx: QuestionUiContext): Promise<string> {
  const answer = await ctx.ui.input(question, "输入你的回答...")
  const trimmed = answer?.trim()
  return trimmed ? trimmed : UNANSWERED
}
