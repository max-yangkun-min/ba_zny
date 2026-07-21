import { memo, useCallback, useEffect, useMemo, useRef } from "react"
import type { CardComponentProps } from "../../../lib/card-registry"
import { useCardState } from "../../../hooks/use-card-state"
import { Check } from "lucide-react"

interface ExperienceCardSection {
  title: string
  items: string[]
}

interface OptionItem {
  label: string
  value: string
  description?: string
}

interface LearningOptions {
  question: string
  options: OptionItem[]
}

interface ExperienceCardWithOptionsPayload {
  header: {
    strategy_name: string
  }
  sections: ExperienceCardSection[]
  learning_options?: LearningOptions
}

const sectionColors = [
  {
    bg: "border-l-blue-500/50 bg-blue-950/20",
    title: "text-blue-400",
    bullet: "text-blue-500",
  },
  {
    bg: "border-l-amber-500/50 bg-amber-950/20",
    title: "text-amber-400",
    bullet: "text-amber-500",
  },
  {
    bg: "border-l-emerald-500/50 bg-emerald-950/20",
    title: "text-emerald-400",
    bullet: "text-emerald-500",
  },
  {
    bg: "border-l-purple-500/50 bg-purple-950/20",
    title: "text-purple-400",
    bullet: "text-purple-500",
  },
]

function ExperienceCardWithOptionsInner({ card, sendMessage }: CardComponentProps) {
  const payload = card.payload as ExperienceCardWithOptionsPayload | undefined

  const cardId = useMemo(() => `experience-card-${card.id}`, [card.id])

  const [selectedOption, setSelectedOption] = useCardState<string | null>(
    `${cardId}-selectedOption`,
    null,
  )
  const [isSending, setIsSending] = useCardState<boolean>(`${cardId}-isSending`, false)
  const [showProcessing, setShowProcessing] = useCardState<boolean>(
    `${cardId}-showProcessing`,
    false,
  )

  const sendMessageRef = useRef(sendMessage)
  sendMessageRef.current = sendMessage

  const processingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const handleOptionClick = useCallback(
    async (option: OptionItem) => {
      if (selectedOption || isSending) return

      setSelectedOption(option.value)
      setIsSending(true)
      setShowProcessing(true)

      if (processingTimerRef.current) {
        clearTimeout(processingTimerRef.current)
      }

      processingTimerRef.current = setTimeout(() => {
        setShowProcessing(false)
      }, 5000)

      const currentSendMessage = sendMessageRef.current
      if (currentSendMessage) {
        try {
          await currentSendMessage(option.label)
          setIsSending(false)
        } catch (error) {
          console.error("发送选项失败:", error)
          setSelectedOption(null)
          setIsSending(false)
          setShowProcessing(false)
          if (processingTimerRef.current) {
            clearTimeout(processingTimerRef.current)
          }
        }
      } else {
        console.warn("sendMessage 函数未提供，无法发送用户选择")
        setIsSending(false)
        setShowProcessing(false)
        if (processingTimerRef.current) {
          clearTimeout(processingTimerRef.current)
        }
      }
    },
    [selectedOption, isSending, setSelectedOption, setIsSending, setShowProcessing],
  )

  useEffect(() => {
    return () => {
      if (processingTimerRef.current) {
        clearTimeout(processingTimerRef.current)
      }
    }
  }, [])

  if (!payload?.header?.strategy_name || !payload?.sections) {
    return (
      <div className="w-full rounded-lg border border-red-500/50 bg-red-500/10 p-4">
        <p className="text-red-400">经验卡片数据格式错误</p>
      </div>
    )
  }

  return (
    <div className="w-full overflow-hidden rounded-lg border-2 border-[hsl(var(--primary)/0.3)] shadow-lg transition-shadow duration-300 hover:shadow-xl">
      {/* 标题栏 */}
      <div className="border-b-2 border-[hsl(var(--primary)/0.2)] bg-gradient-to-br from-[hsl(var(--primary)/0.15)] via-[hsl(var(--primary)/0.1)] to-[hsl(var(--primary)/0.05)] px-6 pb-4 pt-5">
        <h3 className="bg-gradient-to-r from-[hsl(var(--primary))] via-[hsl(var(--primary)/0.8)] to-[hsl(var(--primary)/0.6)] bg-clip-text text-center text-lg font-bold text-transparent">
          敌方策略：{payload.header.strategy_name}
        </h3>
      </div>

      {/* 经验内容部分 */}
      {payload.sections.map((section, sectionIndex) => {
        const colors = sectionColors[sectionIndex % sectionColors.length]
        const isLast =
          sectionIndex === payload.sections.length - 1 && !payload.learning_options

        return (
          <div
            key={sectionIndex}
            className={`border-l-4 p-4 transition-colors duration-200 ${colors.bg} ${
              !isLast ? "border-b border-[hsl(var(--border)/0.5)]" : ""
            }`}
          >
            <h3
              className={`mb-3 flex items-center gap-2 text-base font-bold ${colors.title}`}
            >
              <span className="inline-block h-1.5 w-1.5 rounded-full bg-current" />
              {section.title}
            </h3>
            <ul className="space-y-2">
              {section.items.map((item, itemIndex) => (
                <li key={itemIndex} className="group flex items-start gap-2.5 text-sm">
                  <span
                    className={`mt-0.5 font-bold transition-transform duration-200 group-hover:scale-125 ${colors.bullet}`}
                  >
                    ▸
                  </span>
                  <span className="flex-1 leading-relaxed text-[hsl(var(--foreground)/0.9)]">
                    {item}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )
      })}

      {/* 学习确认选项部分 */}
      {payload.learning_options && (
        <div className="border-t-2 border-[hsl(var(--primary)/0.1)] bg-gradient-to-br from-[hsl(var(--muted)/0.4)] via-[hsl(var(--muted)/0.3)] to-[hsl(var(--muted)/0.2)] p-5">
          {/* 问题文本 */}
          <div className="mb-4 flex items-start gap-2 rounded-lg border-l-4 border-[hsl(var(--primary)/0.4)] bg-[hsl(var(--primary)/0.05)] p-3 text-sm font-semibold text-[hsl(var(--foreground))]">
            <span className="mt-1.5 inline-block h-1.5 w-1.5 rounded-full bg-[hsl(var(--primary))]" />
            <span className="flex-1">{payload.learning_options.question}</span>
          </div>

          {/* 选项列表 */}
          <div className="flex flex-col gap-3">
            {payload.learning_options.options.map((option, index) => {
              const isSelected = selectedOption === option.value
              const isDisabled = selectedOption !== null && !isSelected

              return (
                <button
                  key={index}
                  type="button"
                  className={`
                    block w-full transform rounded-xl border-2 px-4 py-3
                    text-left transition-all duration-300
                    hover:scale-[1.02] active:scale-[0.98]
                    ${
                      isSelected
                        ? "border-[hsl(var(--primary))] bg-gradient-to-br from-[hsl(var(--primary))] to-[hsl(var(--primary)/0.8)] text-[hsl(var(--primary-foreground))] shadow-lg"
                        : "border-[hsl(var(--border)/0.6)] bg-[hsl(var(--card)/0.8)] backdrop-blur-sm hover:border-[hsl(var(--primary)/0.3)] hover:bg-[hsl(var(--accent)/0.5)] hover:shadow-md"
                    }
                    ${isDisabled ? "cursor-not-allowed opacity-50 hover:scale-100" : "cursor-pointer"}
                  `}
                  onClick={() => handleOptionClick(option)}
                  disabled={isDisabled || isSending}
                >
                  <div className="flex w-full items-start gap-3">
                    <div className="mt-0.5 flex-shrink-0">
                      {isSelected ? (
                        <div className="flex h-5 w-5 items-center justify-center rounded-full bg-[hsl(var(--primary-foreground)/0.2)]">
                          <Check className="h-3.5 w-3.5" />
                        </div>
                      ) : (
                        <div className="h-5 w-5 rounded-full border-2 border-current opacity-60 transition-opacity hover:opacity-100" />
                      )}
                    </div>

                    <div className="min-w-0 flex-1 overflow-hidden">
                      <div
                        className={`break-words text-sm font-semibold whitespace-normal ${
                          isSelected ? "" : "text-[hsl(var(--foreground))]"
                        }`}
                      >
                        {option.label}
                      </div>
                      {option.description && (
                        <div
                          className={`mt-1.5 break-words text-xs leading-relaxed whitespace-normal ${
                            isSelected
                              ? "opacity-90"
                              : "text-[hsl(var(--muted-foreground))]"
                          }`}
                        >
                          {option.description}
                        </div>
                      )}
                    </div>
                  </div>
                </button>
              )
            })}
          </div>

          {/* 提示文本 */}
          {!selectedOption && (
            <div className="mt-3 rounded-lg border border-[hsl(var(--border)/0.3)] bg-[hsl(var(--muted)/0.3)] px-3 py-2 text-center text-xs text-[hsl(var(--muted-foreground))]">
              请选择您的决策
            </div>
          )}
          {showProcessing && (
            <div className="mt-3 animate-pulse rounded-lg border border-[hsl(var(--primary)/0.3)] bg-[hsl(var(--primary)/0.1)] px-3 py-2 text-center text-xs font-medium text-[hsl(var(--primary))]">
              已选择，正在处理...
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function cardPropsAreEqual(prevProps: CardComponentProps, nextProps: CardComponentProps) {
  const prevCard = prevProps.card
  const nextCard = nextProps.card

  return (
    prevCard.id === nextCard.id &&
    prevCard.type === nextCard.type &&
    prevCard.title === nextCard.title &&
    JSON.stringify(prevCard.payload) === JSON.stringify(nextCard.payload)
  )
}

export const ExperienceCardWithOptions = memo(ExperienceCardWithOptionsInner, cardPropsAreEqual)
ExperienceCardWithOptions.displayName = "ExperienceCardWithOptions"
