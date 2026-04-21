import { type ChatMessage, getTextContent, groupMessagesByLoop } from "@agent/core"
import {
  AssistantTurnBlock,
  ErrorMessageBlock,
  UserMessageBubble,
  isErrorMessage,
  isUserMessage,
} from "@agent/core/chat"
import { ChevronDown, FileText, Image as ImageIcon, Layers, MessagesSquare } from "lucide-react"
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react"
import { StickToBottom, useStickToBottomContext } from "use-stick-to-bottom"
import type { TaskGroupStatus } from "../../task/task-hierarchy"
import type { StepMessageRange } from "../hooks/use-message-step-map"
import { FigurePairCarousel, FileCard, pairFigureExplanation, sortFiles } from "../right/FileCard"
import { type StepInfo, useShipAttackStore } from "../store"
import { FullscreenStageCard } from "./FullscreenStageCard"

interface Props {
  sessionId?: string
  messages: ChatMessage[]
  stepRanges: StepMessageRange[]
  steps: StepInfo[]
  isStreaming: boolean
  onAnswer?: (answer: string, toolCallId: string, answerData: Record<string, unknown>) => void
  sessionStatus?: string
}

interface Section {
  stepIndex: number | null
  stepNumber: number | null
  messages: ChatMessage[]
}

const STATUS_LABELS: Record<TaskGroupStatus, { label: string; className: string }> = {
  done: { label: "已完成", className: "bg-emerald-100 text-emerald-700" },
  in_progress: { label: "进行中", className: "bg-blue-100 text-blue-700" },
  pending: { label: "待执行", className: "bg-gray-100 text-gray-500" },
  failed: { label: "失败", className: "bg-red-100 text-red-700" },
}

/**
 * 全屏模式的分步视图：每个步骤渲染成一张完整的"档案卡"，包含
 *   1. Header（步骤号+标题+状态+折叠箭头）
 *   2. 对话消息区（白底 + 左侧彩色竖条）
 *   3. 阶段总结 + 关键输出（浅灰底 + 青色标签 + 纵向堆叠）
 *   4. 过程展示图文产物（白底 + 琥珀色标签 + 米黄底图表块）
 *
 * 三区之间通过底色差（白/灰/白）+ 分隔线双重分隔，视觉界限清晰。
 * 折叠态只保留 Header，点击整个 Header 切换展开/收起（仅影响该卡）。
 */
export function FullscreenSteppedView({
  sessionId,
  messages,
  stepRanges,
  steps,
  onAnswer,
  sessionStatus,
}: Props) {
  const sectionRefs = useRef(new Map<number, HTMLElement>())
  const isScrollingRef = useRef(false)

  const scrollToStep = useShipAttackStore((s) => s.scrollToStep)
  const clearScrollRequest = useShipAttackStore((s) => s.clearScrollRequest)
  const selectStep = useShipAttackStore((s) => s.selectStep)

  const sections = useMemo<Section[]>(() => {
    if (stepRanges.length === 0) {
      if (messages.length === 0 && steps.length === 0) return []
      if (messages.length === 0) {
        return steps.map((s, idx) => ({ stepIndex: idx, stepNumber: s.stepNumber, messages: [] }))
      }
      return [{ stepIndex: null, stepNumber: null, messages }]
    }

    const sorted = [...stepRanges].sort((a, b) => a.startIndex - b.startIndex)
    const result: Section[] = []

    if (sorted[0].startIndex > 0) {
      result.push({
        stepIndex: null,
        stepNumber: null,
        messages: messages.slice(0, sorted[0].startIndex),
      })
    }

    // 注意：最后一条 range 的结尾不能用 messages.length，否则它后面的自由对话
    // （例如 user 问文件内容、agent 回答）会被整块塞进最后一个 step 卡片的
    // 对话区 —— 在全屏模式下对话区又下接阶段总结/过程展示卡，视觉上就会
    // 看起来"尾部 user 气泡出现在卡片中间"。我们用 range.endIndex（它在
    // useMessageStepMap 里已经精确算成"最后一条带 stepN tag 的消息 + 1"）
    // 作为 section 上界，剩下的消息单独进一个无 step 的尾部 section。
    for (let i = 0; i < sorted.length; i++) {
      const start = sorted[i].startIndex
      const nextStart = i + 1 < sorted.length ? sorted[i + 1].startIndex : messages.length
      const end = Math.min(sorted[i].endIndex ?? nextStart, nextStart)
      const stepIdx = steps.findIndex((s) => s.stepNumber === sorted[i].stepNumber)
      result.push({
        stepIndex: stepIdx >= 0 ? stepIdx : null,
        stepNumber: sorted[i].stepNumber,
        messages: messages.slice(start, end),
      })
      // 若本 range 吃完后到下一 range 之间还有 gap 消息（无 step 归属），
      // 也作为独立 pre-section 插入，保持顺序不乱。
      if (end < nextStart) {
        result.push({
          stepIndex: null,
          stepNumber: null,
          messages: messages.slice(end, nextStart),
        })
      }
    }

    return result
  }, [messages, stepRanges, steps])

  const renderedSections = useMemo(() => {
    return sections.map((section) => {
      const visible = section.messages.filter((msg) => msg.role !== "tool")
      const groups = groupMessagesByLoop(visible)
      const step = section.stepIndex != null ? steps[section.stepIndex] : null
      return { ...section, groups, step }
    })
  }, [sections, steps])

  useEffect(() => {
    if (scrollToStep == null) return
    const el = sectionRefs.current.get(scrollToStep)
    if (el) {
      isScrollingRef.current = true
      el.scrollIntoView({ behavior: "smooth", block: "start" })
      setTimeout(() => {
        isScrollingRef.current = false
      }, 500)
    }
    clearScrollRequest()
  }, [scrollToStep, clearScrollRequest])

  const contentRef = useRef<HTMLDivElement>(null)
  const scrollContainerRef = useRef<HTMLElement | null>(null)

  const onScroll = useEffectEvent(() => {
    if (isScrollingRef.current) return
    const container = scrollContainerRef.current
    if (!container) return
    const containerRect = container.getBoundingClientRect()
    const targetY = containerRect.top + containerRect.height * 0.15
    let bestStep: number | null = null
    let bestDistance = Number.POSITIVE_INFINITY
    for (const [stepIndex, el] of sectionRefs.current) {
      const rect = el.getBoundingClientRect()
      if (rect.bottom < containerRect.top || rect.top > containerRect.bottom) continue
      const distance = Math.abs(rect.top - targetY)
      if (distance < bestDistance) {
        bestDistance = distance
        bestStep = stepIndex
      }
    }
    if (bestStep != null) {
      selectStep(bestStep)
    }
  })

  useEffect(() => {
    let el: HTMLElement | null = contentRef.current
    while (el) {
      const overflow = getComputedStyle(el).overflowY
      if (overflow === "auto" || overflow === "scroll") {
        scrollContainerRef.current = el
        break
      }
      el = el.parentElement
    }
    const scrollEl = scrollContainerRef.current
    if (!scrollEl) return
    scrollEl.addEventListener("scroll", onScroll, { passive: true })
    return () => scrollEl.removeEventListener("scroll", onScroll)
  }, [onScroll])

  return (
    <StickToBottom className="relative min-h-0 flex-1 overflow-y-hidden" resize="smooth">
      <StickToBottom.Content className="px-4 py-8">
        <div ref={contentRef} className="mx-auto flex max-w-4xl flex-col gap-5">
          {renderedSections.map((section, sIdx) => (
            <SectionBlock
              // 同 stepNumber 可能出现多次（what-if 重跑后旧 + 新两份），必须把
              // 位置信息带进 key，否则 React 会按 "step-N" 误复用节点，导致后续
              // section 的消息被挤进前一份的状态里（症状：最尾的 user 气泡出现
              // 在中间某个卡片内部）。stepIndex 对同一 step 的重复 section 也
              // 相同，所以仍需加 sIdx 作为最终保险。
              key={
                section.stepNumber != null
                  ? `step-${section.stepNumber}-${sIdx}`
                  : `pre-${sIdx}`
              }
              stepIndex={section.stepIndex}
              sectionRefs={sectionRefs}
            >
              {section.step ? (
                <StepCard
                  step={section.step}
                  stepIndex={section.stepIndex!}
                  sessionId={sessionId}
                  groups={section.groups}
                  onAnswer={onAnswer}
                  sessionStatus={sessionStatus}
                />
              ) : (
                <NoStepGroup
                  groups={section.groups}
                  sessionId={sessionId}
                  onAnswer={onAnswer}
                  sessionStatus={sessionStatus}
                />
              )}
            </SectionBlock>
          ))}
        </div>
      </StickToBottom.Content>
      <ScrollToBottomButton />
    </StickToBottom>
  )
}

type MessageGroup = ReturnType<typeof groupMessagesByLoop>[number]

function StepCard({
  step,
  stepIndex,
  sessionId,
  groups,
  onAnswer,
  sessionStatus,
}: {
  step: StepInfo
  stepIndex: number
  sessionId?: string
  groups: MessageGroup[]
  onAnswer?: (answer: string, toolCallId: string, answerData: Record<string, unknown>) => void
  sessionStatus?: string
}) {
  const [open, setOpen] = useState(true)
  const statusCfg = STATUS_LABELS[step.status]

  const visibleFiles = step.files.filter((f) => f.fileName !== "summary.md")
  const { pairs, unpaired, others } = pairFigureExplanation(visibleFiles)
  const standaloneFiles = sortFiles([...unpaired, ...others])
  const hasProcess = pairs.length > 0 || standaloneFiles.length > 0

  return (
    <article className="overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-sm">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-3 border-b border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.3)] px-5 py-3 text-left transition-colors hover:bg-[hsl(var(--muted)/0.5)]"
      >
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--primary))] text-[13px] font-bold text-[hsl(var(--primary-foreground))]">
          {step.stepNumber}
        </span>
        <span className="flex-1 truncate text-[15px] font-semibold text-[hsl(var(--foreground))]">
          {step.stepTitle}
        </span>
        <span
          className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${statusCfg.className}`}
        >
          {statusCfg.label}
        </span>
        <ChevronDown
          size={16}
          className={`shrink-0 text-[hsl(var(--muted-foreground))] transition-transform ${open ? "" : "-rotate-90"}`}
        />
      </button>

      {open && (
        <>
          {groups.length > 0 && (
            <ConversationSection
              groups={groups}
              sessionId={sessionId}
              onAnswer={onAnswer}
              sessionStatus={sessionStatus}
            />
          )}

          {sessionId && (
            <section className="border-t border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.25)] px-5 py-4">
              <SectionLabel
                icon={<Layers size={12} />}
                text="阶段总结 · 关键输出"
                colorClass="text-teal-700 dark:text-teal-400"
              />
              <FullscreenStageCard step={step} stepIndex={stepIndex} sessionId={sessionId} />
            </section>
          )}

          {sessionId && (
            <section className="border-t border-[hsl(var(--border))] bg-[hsl(var(--card))] px-5 py-4">
              <SectionLabel
                icon={<ImageIcon size={12} />}
                text="过程展示 · 图文产物"
                colorClass="text-amber-700 dark:text-amber-400"
              />
              {!hasProcess ? (
                <div className="flex flex-col items-center justify-center py-8 text-[hsl(var(--muted-foreground))]">
                  <FileText size={18} className="mb-2 opacity-40" />
                  <span className="text-xs">该步骤暂无图文产物</span>
                </div>
              ) : (
                <div className="rounded-lg border border-amber-200/60 bg-amber-50/40 p-3 dark:border-amber-900/30 dark:bg-amber-950/20">
                  <div className="flex flex-col gap-3">
                    {pairs.length > 0 && (
                      <FigurePairCarousel
                        key={`${sessionId}:${step.stepNumber}`}
                        pairs={pairs}
                        sessionId={sessionId}
                      />
                    )}
                    {standaloneFiles.map((file) => (
                      <FileCard key={file.path} file={file} sessionId={sessionId} />
                    ))}
                  </div>
                </div>
              )}
            </section>
          )}
        </>
      )}
    </article>
  )
}

function ConversationSection({
  groups,
  sessionId,
  onAnswer,
  sessionStatus,
}: {
  groups: MessageGroup[]
  sessionId?: string
  onAnswer?: (answer: string, toolCallId: string, answerData: Record<string, unknown>) => void
  sessionStatus?: string
}) {
  return (
    <section className="bg-[hsl(var(--card))] px-5 py-4">
      <SectionLabel
        icon={<MessagesSquare size={12} />}
        text="工具调用 · Agent 对话"
        colorClass="text-slate-500 dark:text-slate-400"
      />
      <div className="flex gap-4 border-l-[3px] border-[hsl(var(--primary)/0.25)] pl-4">
        <div className="flex flex-1 flex-col gap-5">
          {groups.map((group, gIdx) => (
            <div
              key={group.root?.entry_id ?? `g-${gIdx}`}
              data-entry-id={group.root?.entry_id ?? undefined}
              className="msg-animate"
            >
              {group.root &&
                (group.root.role === "assistant" ? (
                  <AssistantTurnBlock
                    turnKey={group.root.entry_id ?? `fullscreen-${gIdx}`}
                    sessionId={sessionId ?? "ship-attack"}
                    messages={[group.root]}
                    isStreaming={group.root.status === "streaming"}
                    onAnswer={onAnswer}
                    sessionStatus={sessionStatus}
                    forceExpanded
                  />
                ) : isUserMessage(group.root) ? (
                  <UserMessageBubble message={group.root} />
                ) : isErrorMessage(group.root) ? (
                  <ErrorMessageBlock message={group.root} />
                ) : null)}
              {group.childLoops.map((loop) => (
                <LoopGroup
                  key={loop.loopName}
                  sessionId={sessionId}
                  loopName={loop.loopName}
                  messages={loop.messages}
                  onAnswer={onAnswer}
                  sessionStatus={sessionStatus}
                />
              ))}
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}

function NoStepGroup({
  groups,
  sessionId,
  onAnswer,
  sessionStatus,
}: {
  groups: MessageGroup[]
  sessionId?: string
  onAnswer?: (answer: string, toolCallId: string, answerData: Record<string, unknown>) => void
  sessionStatus?: string
}) {
  if (groups.length === 0) return null
  return (
    <div className="flex flex-col gap-5 px-1">
      {groups.map((group, gIdx) => (
        <div
          key={group.root?.entry_id ?? `g-${gIdx}`}
          data-entry-id={group.root?.entry_id ?? undefined}
          className="msg-animate"
        >
          {group.root &&
            (group.root.role === "assistant" ? (
              <AssistantTurnBlock
                turnKey={group.root.entry_id ?? `fullscreen-pre-${gIdx}`}
                sessionId={sessionId ?? "ship-attack"}
                messages={[group.root]}
                isStreaming={group.root.status === "streaming"}
                onAnswer={onAnswer}
                sessionStatus={sessionStatus}
                forceExpanded
              />
            ) : isUserMessage(group.root) ? (
              <UserMessageBubble message={group.root} />
            ) : isErrorMessage(group.root) ? (
              <ErrorMessageBlock message={group.root} />
            ) : null)}
          {group.childLoops.map((loop) => (
            <LoopGroup
              key={loop.loopName}
              sessionId={sessionId}
              loopName={loop.loopName}
              messages={loop.messages}
              onAnswer={onAnswer}
              sessionStatus={sessionStatus}
            />
          ))}
        </div>
      ))}
    </div>
  )
}

function SectionLabel({
  icon,
  text,
  colorClass,
}: {
  icon: React.ReactNode
  text: string
  colorClass: string
}) {
  return (
    <div className={`mb-3 flex items-center gap-1.5 ${colorClass}`}>
      {icon}
      <span className="text-[10px] font-semibold uppercase tracking-wider">{text}</span>
    </div>
  )
}

function SectionBlock({
  stepIndex,
  sectionRefs,
  children,
}: {
  stepIndex: number | null
  sectionRefs: React.MutableRefObject<Map<number, HTMLElement>>
  children: React.ReactNode
}) {
  const ref = useCallback(
    (el: HTMLElement | null) => {
      if (stepIndex != null) {
        if (el) sectionRefs.current.set(stepIndex, el)
        else sectionRefs.current.delete(stepIndex)
      }
    },
    [stepIndex, sectionRefs],
  )
  return <section ref={ref}>{children}</section>
}

function ScrollToBottomButton() {
  const { isAtBottom, scrollToBottom } = useStickToBottomContext()
  if (isAtBottom) return null
  return (
    <button
      type="button"
      onClick={() => scrollToBottom()}
      className="absolute bottom-4 right-4 flex items-center gap-1 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] shadow-lg transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
    >
      <ChevronDown size={14} />
      <span>滚动到底部</span>
    </button>
  )
}

function LoopGroup({
  sessionId,
  loopName,
  messages,
  onAnswer,
  sessionStatus,
}: {
  sessionId?: string
  loopName: string
  messages: ChatMessage[]
  onAnswer?: (answer: string, toolCallId: string, answerData: Record<string, unknown>) => void
  sessionStatus?: string
}) {
  // 全屏模式下默认全展开，让用户一眼看清每步的完整上下文
  const [open, setOpen] = useState(true)
  void sessionStatus
  const summary = getTextContent(messages[messages.length - 1]?.content ?? "").trim()
  const shortSummary = summary ? summary.slice(0, 80) : `${messages.length} 条消息`

  return (
    <div className="ml-6 mt-3 overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card)/0.65)]">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
      >
        <ChevronDown size={12} className={`transition-transform ${open ? "" : "-rotate-90"}`} />
        <span className="font-medium text-[hsl(var(--foreground))]">{loopName}</span>
        <span className="truncate">{shortSummary}</span>
      </button>
      {open && (
        <div className="border-t border-[hsl(var(--border))] px-3 py-3">
          <div className="flex flex-col gap-3">
            {messages.map((message, idx) => (
              <div key={message.entry_id ?? `${loopName}-${message.timestamp}`}>
                {message.role === "assistant" ? (
                  <AssistantTurnBlock
                    turnKey={message.entry_id ?? `${loopName}-${idx}`}
                    sessionId={sessionId ?? loopName}
                    messages={[message]}
                    isStreaming={false}
                    onAnswer={onAnswer}
                    sessionStatus={sessionStatus}
                    forceExpanded
                  />
                ) : isUserMessage(message) ? (
                  <UserMessageBubble message={message} />
                ) : isErrorMessage(message) ? (
                  <ErrorMessageBlock message={message} />
                ) : null}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
