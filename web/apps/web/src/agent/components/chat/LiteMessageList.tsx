import { useVirtualizer } from "@tanstack/react-virtual"
import { ArrowRight, BookOpen, Download, ExternalLink, FilePenLine, FileText, Loader2, Search, Terminal, Wrench } from "lucide-react"
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  extractTextAttachments,
  getTextContent,
  normalizeMessageContent,
} from "../../lib/chat"
import { trackSessionEvent, trackSessionEventOnce } from "../../lib/analytics"
import { buildCitationsFromToolCalls, type CitationEntry } from "../../lib/citations"
import { useBladeClient } from "../../provider"
import type { ChatMessage, ToolCallInfo } from "../../schemas/message"
import type { PostChatFollowup } from "../../schemas/projection"
import type { ResultFeedback as SavedResultFeedback } from "@blade-hq/agent-client"
import { chatErrorForDisplay } from "@blade-hq/agent-client"
import { collectMemoryRefs, MemoryRefsHint, useMessagePin } from "@blade-hq/agent-react"
import { useChatStore, type AgentLoopInfo } from "../../stores/chat-store"
import { useUiBridgeStore } from "../../stores/ui-bridge-store"
import type { AskUserAnswerData } from "./AskUserQuestionBlock"
import { isErrorMessage, isUserMessage } from "./UserMessageBubble"
import {
  collectTurnMessages,
  getPersistentAskUserQuestions,
  toolCallAnswered,
} from "./assistant-turn-questions"
import { buildMessageListBlocks } from "./message-list-blocks"
import { ContextGroupCard } from "./ContextCard"
import { getToolDescription, getToolTone } from "./display-utils"
import { HistoricalResultFeedback, ResultFeedback } from "./ResultFeedback"
import { MarkdownContent } from "../markdown/MarkdownContent"

// zustand v5 用 Object.is 比较快照，selector 每次返回新对象会导致无限重渲染。
const EMPTY_AGENT_LOOPS: Record<string, AgentLoopInfo> = {}

// 只有真实存在交互提问时才加载题卡及其工具渲染依赖。
const QuestionBlock = lazy(async () => {
  const module = await import("./ToolCallBlock")
  return { default: module.ToolCallBlock }
})

type TextRow = {
  type: "text"
  key: string
  role: "user" | "assistant" | "error"
  text: string
  entryIds: string[]
  failed?: boolean
  /** 本轮（含子智能体循环）真实检索到的引用证据，只有 assistant 文本行才有——
   * 跟 AssistantTurnBlock.tsx 的 turnToolCalls/citations 同一套算法，不然轻量
   * 模式下 kb_search 的 [n] 角标只能停在纯文本，点不开、也 hover 不出来源。 */
  citations?: Record<number, CitationEntry>
}
type MemoryRefsRow = { type: "memory-refs"; key: string; refs: NonNullable<ChatMessage["memory_refs"]> }

type FollowupRow = {
  type: "followup"
  key: string
  followup: PostChatFollowup
}

type HistoricalFeedbackRow = {
  type: "historical-feedback"
  key: string
  feedback: SavedResultFeedback
}

type QuestionRow = {
  type: "question"
  key: string
  toolCall: ToolCallInfo
  turnBlocks: ChatMessage["blocks"]
}
type ToolDescriptionRow = {
  type: "tool-description"
  key: string
  description: string
  running: boolean
}

type ContextGroupRow = {
  type: "context-group"
  key: string
  contexts: NonNullable<ChatMessage["context"]>[]
}
type ContextDividerRow = { type: "context-divider"; key: string }

type LiteRow =
  | TextRow
  | MemoryRefsRow
  | FollowupRow
  | HistoricalFeedbackRow
  | QuestionRow
  | ToolDescriptionRow
  | ContextGroupRow
  | ContextDividerRow

const LITE_LOADING_INDICATOR_HEIGHT = 38

function messageText(message: ChatMessage) {
  return getTextContent(normalizeMessageContent(message.content)).trim()
}

function userMessageText(message: ChatMessage) {
  const { cleanText, attachments } = extractTextAttachments(
    normalizeMessageContent(message.content),
  )
  const text = cleanText.trim()
  if (text) return text
  return attachments.length > 0 ? "（已上传文件）" : ""
}

export function buildLiteRows({
  messages,
  followup,
  sessionMessages = messages,
  agentLoops = {},
  resultFeedbackByEntry = new Map(),
  showContexts = true,
}: {
  messages: ChatMessage[]
  followup: PostChatFollowup | null
  sessionMessages?: ChatMessage[]
  agentLoops?: Record<string, { toolCallId: string }>
  resultFeedbackByEntry?: ReadonlyMap<string, SavedResultFeedback>
  showContexts?: boolean
}) {
  const blocks = buildMessageListBlocks({
    messages,
    agentLoopNames: new Set(),
    sessionIsStreaming: false,
    showContexts,
  })
  const rows: LiteRow[] = []

  for (const block of blocks) {
    let row: TextRow | null = null
    let turnMessages: ChatMessage[] = []
    const followupMatchesBlock =
      block.type === "assistant_turn" &&
      followup != null &&
      block.messages.some((message) => message.entry_id === followup.assistant_entry_id)
    if (block.type === "message") {
      const role = isUserMessage(block.message)
        ? "user"
        : isErrorMessage(block.message)
          ? "error"
          : null
      if (role) {
        const text = role === "user"
          ? userMessageText(block.message)
          : role === "error"
            ? chatErrorForDisplay(messageText(block.message))
            : messageText(block.message)
        if (text) {
          row = {
            type: "text",
            key: block.message.render_id ?? block.key,
            role,
            text,
            entryIds: block.message.entry_id ? [block.message.entry_id] : [],
          }
        }
      }
    } else if (block.type === "context_group") {
      const contexts = block.messages
        .map((message) => message.context)
        .filter((context) => Boolean(context)) as NonNullable<ChatMessage["context"]>[]
      if (contexts.length > 0) {
        rows.push({ type: "context-group", key: block.key, contexts })
      }
    } else if (block.type === "context_divider") {
      rows.push({ type: "context-divider", key: block.key })
    } else if (block.type === "assistant_turn") {
      // 含子智能体循环的全部工具调用——跟 AssistantTurnBlock.tsx 的 turnToolCalls
      // 同一套算法，kb_search 命中要在本轮范围内找，不能只看单条消息自己的调用。
      // 下面「问题」那段也要用同一份 turnMessages，提到外层的 let 里共用一次计算。
      turnMessages = collectTurnMessages({
        rootMessages: block.messages,
        sessionMessages,
        agentLoops,
      })
      const turnToolCalls = turnMessages
        .filter((m) => m.role === "assistant")
        .flatMap((m) => m.tool_calls ?? [])
      const citations = buildCitationsFromToolCalls(turnToolCalls)
      const hasCitations = Object.keys(citations).length > 0
      block.messages.forEach((message, index) => {
        if (
          message.status === "completed" ||
          message.status === "paused" ||
          message.status === "failed" ||
          message.status === "interrupted"
        ) {
          const text = messageText(message)
          if (text || message.status === "failed") {
            rows.push({
              type: "text",
              key: message.entry_id ?? `${block.key}-assistant-${index}`,
              role: "assistant",
              text,
              entryIds: message.entry_id ? [message.entry_id] : [],
              ...(message.status === "failed" ? { failed: true } : {}),
              ...(hasCitations ? { citations } : {}),
            })
          }
        }
        for (const toolCall of message.tool_calls ?? []) {
          const description = getToolDescription(toolCall)
          const running = getToolTone(toolCall.status) === "running"
          // 轻量模式只显示行为图标；完成态不保留过程文字。
          if (!description || !running) continue
          rows.push({
            type: "tool-description",
            key: `tool-description-${toolCall.id}`,
            description,
            running,
          })
        }
      })
      // 与完整 Chat/SDK 一致：记忆引用只展示根回合自身，子 Agent 的内部上下文不重复归因。
      const memoryRefs = collectMemoryRefs(block.messages)
      if (memoryRefs.length > 0) {
        rows.push({ type: "memory-refs", key: `memory-refs-${block.key}`, refs: memoryRefs })
      }
    }

    if (row) rows.push(row)
    if (block.type === "assistant_turn") {
      for (const question of getPersistentAskUserQuestions(turnMessages)) {
        rows.push({
          type: "question",
          key: `question-${question.toolCall.id}`,
          toolCall: question.toolCall,
          turnBlocks: question.turnBlocks,
        })
      }
    }
    if (followupMatchesBlock) {
      rows.push({
        type: "followup",
        key: `followup-${followup.assistant_entry_id}`,
        followup,
      })
    } else if (block.type === "assistant_turn") {
      const feedback = block.messages
        .map((message) => message.entry_id && resultFeedbackByEntry.get(message.entry_id))
        .find((item): item is SavedResultFeedback => item != null)
      if (feedback) {
        rows.push({
          type: "historical-feedback",
          key: `historical-feedback-${feedback.assistant_entry_id}`,
          feedback,
        })
      }
    }
  }

  return rows
}

export function LiteMessageList({
  sessionId,
  messages,
  followup,
  isViewer,
  isLoadingHistory,
  sessionStatus,
  isStreaming = false,
  resultFeedbackByEntry = new Map(),
  onResultFeedbackSaved,
  onAnswer,
  onLoadOlder,
  historyLoadRevision = 0,
}: {
  sessionId: string
  messages: ChatMessage[]
  followup: PostChatFollowup | null
  isViewer: boolean
  isLoadingHistory: boolean
  sessionStatus?: string
  isStreaming?: boolean
  resultFeedbackByEntry?: ReadonlyMap<string, SavedResultFeedback>
  onResultFeedbackSaved?: (feedback: SavedResultFeedback) => void
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  onLoadOlder?: (beforeCommit?: () => void) => Promise<boolean>
  historyLoadRevision?: number
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const trailingSpacerRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  const scrollFrameRef = useRef<number | null>(null)
  const loadingOlderRef = useRef(false)
  useEffect(() => {
    void historyLoadRevision
    const element = scrollRef.current
    if (!element || !onLoadOlder) return
    const sentinel = document.createElement("div")
    sentinel.dataset.historySentinel = ""
    element.prepend(sentinel)
    let disposed = false
    const loadOlder = async () => {
      if (loadingOlderRef.current) return
      loadingOlderRef.current = true
      let anchorKey: string | undefined
      let anchorOffset = 0
      let height = element.scrollHeight
      const advanced = await onLoadOlder(() => {
        const top = element.getBoundingClientRect().top
        const row = Array.from(element.querySelectorAll<HTMLElement>("[data-lite-row-key]"))
          .find((item) => item.getBoundingClientRect().bottom >= top)
        anchorKey = row?.dataset.liteRowKey
        anchorOffset = row ? row.getBoundingClientRect().top - top : 0
        height = element.scrollHeight
      }).catch(() => false)
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      if (disposed) return
      const anchored = anchorKey
        ? Array.from(element.querySelectorAll<HTMLElement>("[data-lite-row-key]"))
          .find((item) => item.dataset.liteRowKey === anchorKey)
        : null
      element.scrollTop += anchored
        ? anchored.getBoundingClientRect().top - element.getBoundingClientRect().top - anchorOffset
        : element.scrollHeight - height
      loadingOlderRef.current = false
      if (advanced && element.scrollHeight <= element.clientHeight) void loadOlder()
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return
      void loadOlder()
    }, { root: element, rootMargin: "160px 0px 0px" })
    observer.observe(sentinel)
    return () => {
      disposed = true
      loadingOlderRef.current = false
      observer.disconnect()
      sentinel.remove()
    }
  }, [onLoadOlder, historyLoadRevision])
  const showContexts = true
  const agentLoops = useChatStore((state) => state.agentLoops[sessionId] ?? EMPTY_AGENT_LOOPS)
  const askAnswers = useChatStore((state) => state.askAnswers[sessionId])
  const rows = useMemo(
    () =>
      buildLiteRows({
        messages,
        followup,
        sessionMessages: messages,
        agentLoops,
        resultFeedbackByEntry,
        showContexts,
      }),
    [agentLoops, followup, messages, resultFeedbackByEntry],
  )
  const latestUserRow = useMemo(() => {
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const row = rows[index]
      if (row?.type === "text" && row.role === "user") return { row, index }
    }
    return null
  }, [rows])
  const latestUserEntryId = latestUserRow?.row.entryIds.at(-1)
  const activeQuestionId = useMemo(
    () => rows
      .filter((row): row is QuestionRow => row.type === "question" && row.toolCall.status === "pending")
      .at(-1)?.toolCall.id,
    [rows],
  )
  const scrollToLatest = useCallback(() => {
    if (scrollFrameRef.current != null) cancelAnimationFrame(scrollFrameRef.current)
    scrollFrameRef.current = requestAnimationFrame(() => {
      scrollFrameRef.current = null
      const element = scrollRef.current
      if (element) element.scrollTop = element.scrollHeight
    })
  }, [])
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) =>
      rows[index]?.type === "question"
        ? 280
        : rows[index]?.type === "followup"
          ? 150
          : rows[index]?.type === "historical-feedback"
            ? 48
            : rows[index]?.type === "tool-description"
              ? 42
              : 96,
    getItemKey: (index) => rows[index]?.key ?? index,
    overscan: 4,
    onChange: (_instance, sync) => {
      // TanStack Virtual reports async measurement changes with sync=false.
      // Do not steal the scroll position while the user is actively scrolling.
      if (!sync && stickToBottomRef.current) scrollToLatest()
    },
  })
  const totalSize = virtualizer.getTotalSize()
  const latestSignature = rows
    .map((row) =>
      row.type === "text"
        ? `${row.key}:${row.text.length}`
        : row.type === "question"
          ? `${row.key}:${row.toolCall.status ?? ""}`
          : row.type === "tool-description"
            ? `${row.key}:${row.running ? 1 : 0}`
              : row.type === "context-group"
                ? `${row.key}:${row.contexts.length}:${row.contexts.at(-1)?.context_revision ?? ""}`
                : row.type === "context-divider"
                  ? row.key
                  : row.type === "historical-feedback"
              ? `${row.key}:${row.feedback.updated_at}`
              : row.type === "memory-refs"
                ? `${row.key}:${row.refs.length}`
              : `${row.key}:${row.followup.suggestions.length}:${row.followup.final_artifacts?.length ?? 0}`,
    )
    .join("|")

  const getScrollElement = useCallback(() => scrollRef.current, [])
  const getTargetElement = useCallback(() => {
    const key = latestUserRow?.row.key
    if (!key) return null
    return (
      Array.from(
        scrollRef.current?.querySelectorAll<HTMLElement>("[data-lite-row-key]") ?? [],
      ).find((candidate) => candidate.dataset.liteRowKey === key) ?? null
    )
  }, [latestUserRow])
  const getEstimatedTargetScrollTop = useCallback(
    () =>
      latestUserRow
        ? Math.max(0, (virtualizer.getOffsetForIndex(latestUserRow.index, "start")?.[0] ?? 0) - 24)
        : null,
    [latestUserRow, virtualizer],
  )
  const getSpacerHeight = useCallback(
    () => trailingSpacerRef.current?.getBoundingClientRect().height ?? 0,
    [],
  )
  const setSpacerHeight = useCallback((height: number) => {
    if (trailingSpacerRef.current) trailingSpacerRef.current.style.height = `${height}px`
  }, [])
  const stopAutoScroll = useCallback(() => {
    stickToBottomRef.current = false
  }, [])
  const followToBottom = useCallback(() => {
    stickToBottomRef.current = true
    scrollToLatest()
  }, [scrollToLatest])
  const { isActive: isMessagePinActive } = useMessagePin({
    targetKey: latestUserRow?.row.key ?? null,
    pinTarget: latestUserEntryId?.startsWith("local-user-") ?? false,
    layoutKey: `${isStreaming}:${latestSignature}:${totalSize}`,
    getScrollElement,
    getTargetElement,
    getTargetScrollTop: getEstimatedTargetScrollTop,
    getSpacerHeight,
    setSpacerHeight,
    stopAutoScroll,
    scrollToBottom: followToBottom,
  })

  useEffect(() => {
    if (!isLoadingHistory && latestSignature && stickToBottomRef.current) scrollToLatest()
  }, [isLoadingHistory, latestSignature, scrollToLatest])

  useEffect(() => {
    if (!isStreaming || !stickToBottomRef.current) return
    scrollToLatest()
  }, [isStreaming, scrollToLatest])

  useEffect(
    () => () => {
      if (scrollFrameRef.current != null) cancelAnimationFrame(scrollFrameRef.current)
    },
    [],
  )

  return (
    <div
      ref={scrollRef}
      onScroll={(event) => {
        const element = event.currentTarget
        if (isMessagePinActive()) {
          stickToBottomRef.current = false
          return
        }
        stickToBottomRef.current =
          element.scrollHeight - element.scrollTop - element.clientHeight < 80
      }}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-6 sm:px-8"
    >
      {rows.length === 0 ? (
        <div className="grid min-h-full place-items-center text-sm text-[hsl(var(--muted-foreground))]">
          {isLoadingHistory ? "正在加载消息…" : "开始新的对话吧"}
        </div>
      ) : (
        <div
          className="relative mx-auto w-full max-w-3xl"
          style={{
            height:
              totalSize + (isStreaming ? LITE_LOADING_INDICATOR_HEIGHT : 0),
          }}
        >
          {virtualizer.getVirtualItems().map((virtualRow) => {
            const row = rows[virtualRow.index]
            if (!row) return null
            return (
              <div
                key={row.key}
                ref={virtualizer.measureElement}
                data-index={virtualRow.index}
                data-lite-row-key={row.key}
                className="absolute left-0 top-0 w-full pb-5"
                style={{ transform: `translateY(${virtualRow.start}px)` }}
              >
                {row.type === "text" ? (
                  <PlainTextMessage row={row} sessionId={sessionId} />
                ) : row.type === "memory-refs" ? (
                  <MemoryRefsHint refs={row.refs} />
                ) : row.type === "question" ? (
                  <Suspense fallback={<QuestionLoading />}>
                    <QuestionBlock
                      toolCall={row.toolCall}
                      answerData={askAnswers?.[row.toolCall.id]}
                      onAnswer={isViewer ? undefined : onAnswer}
                      answered={toolCallAnswered(
                        row.toolCall,
                        sessionStatus,
                        askAnswers?.[row.toolCall.id],
                      )}
                      sessionId={sessionId}
                      sessionStatus={sessionStatus}
                      isActiveQuestion={row.toolCall.id === activeQuestionId}
                      turnBlocks={row.turnBlocks}
                    />
                  </Suspense>
                ) : row.type === "tool-description" ? (
                  <ToolDescription row={row} />
                ) : row.type === "context-group" ? (
                  <ContextGroupCard contexts={row.contexts} />
                ) : row.type === "context-divider" ? (
                  <div aria-hidden="true" className="h-px w-full bg-[hsl(var(--border)/0.55)]" />
                ) : row.type === "historical-feedback" ? (
                  <HistoricalResultFeedback feedback={row.feedback} />
                ) : (
                  <LiteFollowup
                    sessionId={sessionId}
                    followup={row.followup}
                    isViewer={isViewer}
                    savedFeedback={resultFeedbackByEntry.get(row.followup.assistant_entry_id)}
                    onFeedbackSaved={onResultFeedbackSaved}
                  />
                )}
              </div>
            )
          })}
          {isStreaming ? (
            <div
              className="absolute left-0 top-0 w-full"
              style={{ transform: `translateY(${totalSize}px)` }}
            >
              <LiteLoadingIndicator />
            </div>
          ) : null}
        </div>
      )}
      {rows.length === 0 && isStreaming ? <LiteLoadingIndicator /> : null}
      <div ref={trailingSpacerRef} aria-hidden="true" className="pointer-events-none w-full" />
    </div>
  )
}

function ToolDescription({ row }: { row: ToolDescriptionRow }) {
  const description = row.description
  const Icon = description.includes("搜索")
    ? Search
    : description.includes("执行")
      ? Terminal
      : description.includes("读取")
        ? BookOpen
        : description.includes("文件")
          ? FilePenLine
          : Wrench
  return (
    <div className="flex items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]" title={description}>
      <Icon size={14} className={row.running ? "animate-pulse" : "opacity-55"} aria-hidden="true" />
    </div>
  )
}

function QuestionLoading() {
  return (
    <div className="ml-4 rounded-xl border border-[hsl(var(--border))] p-4 text-sm text-[hsl(var(--muted-foreground))]">
      正在加载问题…
    </div>
  )
}

function PlainTextMessage({
  row,
  sessionId,
}: {
  row: TextRow
  sessionId: string
}) {
  const markdown = (
    <MarkdownContent
      sessionId={sessionId}
      className="lite-chat-markdown [&_p]:whitespace-pre-wrap"
      controls={{ code: true }}
      citations={row.citations}
    >
      {row.text}
    </MarkdownContent>
  )

  if (row.role === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[82%] rounded-[18px] rounded-br-[6px] border border-[hsl(var(--user-msg-border))] bg-[hsl(var(--user-msg-bg))] px-4 py-3 text-sm leading-6 text-[hsl(var(--user-msg-fg))]">
          {markdown}
        </div>
      </div>
    )
  }

  return (
    <div
      className={`break-words text-sm leading-6 ${
        row.role === "error"
          ? "text-[hsl(var(--destructive))]"
          : "text-[hsl(var(--foreground))]"
      }`}
    >
      {row.failed ? (
        <div className="mb-1 w-fit rounded-full border border-[hsl(var(--destructive)/0.3)] bg-[hsl(var(--destructive)/0.1)] px-2.5 py-1 text-[10px] font-medium text-[hsl(var(--destructive))]">
          生成失败
        </div>
      ) : null}
      {markdown}
    </div>
  )
}

function LiteLoadingIndicator() {
  return (
    <output className="flex h-[38px] items-center gap-2 px-1 text-xs text-[hsl(var(--muted-foreground))]" aria-live="polite">
      <Loader2 size={14} className="animate-spin" aria-hidden="true" />
      <span>正在生成中…</span>
    </output>
  )
}

function LiteFollowup({
  sessionId,
  followup,
  isViewer,
  savedFeedback,
  onFeedbackSaved,
}: {
  sessionId: string
  followup: PostChatFollowup
  isViewer: boolean
  savedFeedback?: SavedResultFeedback
  onFeedbackSaved?: (feedback: SavedResultFeedback) => void
}) {
  const client = useBladeClient()
  const [downloadingPath, setDownloadingPath] = useState<string | null>(null)
  const artifacts = followup.final_artifacts ?? []
  useEffect(() => {
    if (followup.suggestions.length > 0) {
      trackSessionEventOnce(
        `followup-shown:${sessionId}:${followup.assistant_entry_id}`,
        "followup_suggestions_shown",
        sessionId,
        {
          assistant_entry_id: followup.assistant_entry_id,
          count: followup.suggestions.length,
        },
      )
    }
    for (let artifactIndex = 0; artifactIndex < artifacts.length; artifactIndex += 1) {
      const artifact = artifacts[artifactIndex]
      if (!artifact) continue
      trackSessionEventOnce(
        `final-artifact-shown:${sessionId}:${followup.assistant_entry_id}:${artifactIndex}`,
        "final_artifacts_shown",
        sessionId,
        {
          assistant_entry_id: followup.assistant_entry_id,
          artifact_index: artifactIndex,
          artifact_kind: artifact.kind,
        },
      )
    }
  }, [artifacts, followup.assistant_entry_id, followup.suggestions.length, sessionId])

  const downloadArtifact = async (target: string, label: string, artifactIndex: number) => {
    if (downloadingPath) return
    setDownloadingPath(target)
    trackSessionEvent("artifact_download_started", sessionId, {
      assistant_entry_id: followup.assistant_entry_id,
      artifact_index: artifactIndex,
      artifact_kind: "file",
    })
    try {
      await client.sessions.downloadFile(sessionId, target, label)
      trackSessionEvent("artifact_download_succeeded", sessionId, {
        assistant_entry_id: followup.assistant_entry_id,
        artifact_index: artifactIndex,
        artifact_kind: "file",
      })
    } catch {
      // 下载失败由浏览器交互自然暴露，不影响消息和其他产物。
    } finally {
      setDownloadingPath(null)
    }
  }

  return (
    <div className="flex flex-col items-start gap-3">
      {artifacts.length > 0 ? (
        <div className="flex w-full flex-col items-start gap-1.5">
          <div className="text-xs text-[hsl(var(--muted-foreground))]">本轮成果</div>
          {artifacts.map((artifact, artifactIndex) =>
            artifact.kind === "link" ? (
              <a
                key={`${artifact.kind}:${artifactIndex}`}
                href={artifact.target}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() =>
                  trackSessionEventOnce(
                    `artifact-opened:${sessionId}:${followup.assistant_entry_id}:${artifactIndex}`,
                    "artifact_opened",
                    sessionId,
                    {
                      assistant_entry_id: followup.assistant_entry_id,
                      artifact_index: artifactIndex,
                      artifact_kind: "link",
                    },
                  )
                }
                className="flex w-[320px] max-w-full items-center gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2.5 text-sm hover:bg-[hsl(var(--muted)/0.5)]"
              >
                <ExternalLink size={16} className="shrink-0" />
                <span className="min-w-0 flex-1 truncate">{artifact.label || artifact.target}</span>
              </a>
            ) : (
              <button
                key={`${artifact.kind}:${artifactIndex}`}
                type="button"
                disabled={downloadingPath === artifact.target}
                onClick={() =>
                  void downloadArtifact(
                    artifact.target,
                    artifact.label || artifact.target.split("/").pop() || "download",
                    artifactIndex,
                  )
                }
                className="flex w-[320px] max-w-full items-center gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2.5 text-sm hover:bg-[hsl(var(--muted)/0.5)]"
              >
                <FileText size={16} className="shrink-0" />
                <span className="min-w-0 flex-1 truncate">{artifact.label || artifact.target}</span>
                <Download size={14} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
              </button>
            ),
          )}
        </div>
      ) : null}
      {followup.suggestions.length > 0 ? (
        <div className="flex max-w-full flex-col items-start gap-1.5">
          <div className="text-xs text-[hsl(var(--muted-foreground))]">下一步可以</div>
          {followup.suggestions.map((suggestion, suggestionIndex) => (
            <button
              key={suggestion}
              type="button"
              disabled={isViewer}
              onClick={() => {
                trackSessionEventOnce(
                  `followup-adopted:${sessionId}:${followup.assistant_entry_id}:${suggestionIndex}`,
                  "followup_suggestion_adopted",
                  sessionId,
                  {
                    assistant_entry_id: followup.assistant_entry_id,
                    suggestion_index: suggestionIndex,
                  },
                )
                useUiBridgeStore.getState().addDraftAppend(sessionId, suggestion, true)
              }}
              className="flex max-w-full items-center gap-2 rounded-xl bg-[hsl(var(--muted)/0.62)] px-3 py-2 text-left text-sm disabled:opacity-60"
            >
              <span>{suggestion}</span>
              <ArrowRight size={14} className="shrink-0" />
            </button>
          ))}
        </div>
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
