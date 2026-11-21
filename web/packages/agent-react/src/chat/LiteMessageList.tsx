import { CompletionNoticeRow, NamedSubagentCard } from "./RelatedWork"
import { ChatLoadingIndicator, isPreparingReply } from "./ChatLoadingIndicator"
import { useChatVirtualizer } from "./runtime/environment"
import { ArrowRight, BookOpen, Download, ExternalLink, FilePenLine, FileText, Search, Terminal, Wrench } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  extractTextAttachments,
  getTextContent,
  normalizeMessageContent,
} from "@blade-hq/agent-client/internal"
import { buildCitationsFromToolCalls, type CitationEntry } from "./lib/citations"
import { useBladeClient } from "../context"
import type { ChatMessage, ToolCallInfo } from "@blade-hq/agent-client/internal"
import type { PostChatFollowup } from "@blade-hq/agent-client/internal"
import type { ResultFeedback as SavedResultFeedback } from "@blade-hq/agent-client/internal"
import { chatErrorForDisplay, completionNotice, type CompletionNotice, isBackgroundWakeMessage, namedSubagent } from "@blade-hq/agent-client/internal"
import { BackgroundWakeNotice } from "../components/BackgroundWakeNotice"
import { PackEventNotice } from "../components/PackEventNotice"
import { packEventTitle } from "@blade-hq/agent-client/internal"
import { collectMemoryRefs, MemoryRefsHint } from "./AssistantTurnBlock"
import { useMessagePin } from "../hooks/use-message-pin"
import { useSessionState } from "./runtime/session-source"
import { useComposerBridge } from "./runtime/environment"
import type { AskUserAnswerData } from "./AskUserQuestionBlock"
import { isErrorMessage, isUserMessage } from "./UserMessageBubble"
import {
  collectTurnMessages,
  getPersistentAskUserQuestions,
  toolCallAnswered,
} from "./assistant-turn-questions"
import { buildMessageListBlocks } from "./message-list-blocks"
import { ContextGroupCard } from "../components/ContextCard"
import { getToolDescription, getToolTone } from "./display-utils"
import { HistoricalResultFeedback, ResultFeedback } from "./ResultFeedback"
import { ToolCallBlock as QuestionBlock } from "./ToolCallBlock"
import { MarkdownContent } from "./markdown/MarkdownContent"


type TextRow = {
  type: "text"
  key: string
  role: "user" | "assistant" | "error"
  text: string
  entryIds: string[]
  failed?: boolean
  sending?: boolean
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
  | { type: "background-wakeup"; key: string }
  | { type: "completion-notice"; key: string; notice: CompletionNotice }
  | { type: "named-subagent"; key: string; tool: ToolCallInfo }
  | { type: "pack-event"; key: string; title: string }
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
  showContexts = false,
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
      const sourceTitle = packEventTitle(block.message)
      if (sourceTitle) rows.push({ type: "pack-event", key: `${block.key}:pack-event`, title: sourceTitle })
      const notice = completionNotice(block.message.blocks)
      if (notice) {
        rows.push({ type: "completion-notice", key: block.key, notice })
        continue
      }
      if (isBackgroundWakeMessage(block.message)) {
        rows.push({ type: "background-wakeup", key: block.message.render_id ?? block.key })
        continue
      }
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
            sending: role === "user" && block.message.status === "streaming",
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
          if (namedSubagent(toolCall)) {
            rows.push({ type: "named-subagent", key: toolCall.id, tool: toolCall })
            continue
          }
          const description = getToolDescription(toolCall)
          const running = getToolTone(toolCall.status) === "running"
          if (!description || !running) continue
          rows.push({
            type: "tool-description",
            key: `tool-description-${toolCall.id}`,
            description,
            running,
          })
        }
      })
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
  const showContexts = false
  const agentLoops = useSessionState(sessionId, (state) => state.agentLoops)
  const askAnswers = useSessionState(sessionId, (state) => state.askAnswers)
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
  const { virtualizer } = useChatVirtualizer({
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
                : row.type === "context-divider" || row.type === "background-wakeup" || row.type === "pack-event"
                  ? row.key
                  : row.type === "historical-feedback"
              ? `${row.key}:${row.feedback.updated_at}`
              : row.type === "memory-refs"
                ? `${row.key}:${row.refs.length}`
              : row.type === "followup"
                  ? `${row.key}:${row.followup.suggestions.length}:${row.followup.final_artifacts?.length ?? 0}`
                  : row.key,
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
    isStreaming,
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
          className="relative mx-auto w-full max-w-[var(--blade-chat-width,780px)]"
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
                ) : row.type === "completion-notice" ? (
                  <CompletionNoticeRow notice={row.notice} />
                ) : row.type === "named-subagent" ? (
                  <NamedSubagentCard tool={row.tool} sessionId={sessionId} />
                ) : row.type === "background-wakeup" ? (
                  <BackgroundWakeNotice />
                ) : row.type === "pack-event" ? (
                  <PackEventNotice title={row.title} />
                ) : row.type === "memory-refs" ? (
                  <MemoryRefsHint refs={row.refs} />
                ) : row.type === "question" ? (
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
              <ChatLoadingIndicator preparing={isPreparingReply(messages)} />
            </div>
          ) : null}
        </div>
      )}
      {rows.length === 0 && isStreaming ? <ChatLoadingIndicator preparing={isPreparingReply(messages)} /> : null}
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
        <div className={`max-w-[82%] rounded-[24px] bg-[hsl(var(--user-msg-bg))] px-4 py-2.5 text-base leading-[1.7] transition-colors duration-200 ${row.sending ? "text-[hsl(var(--muted-foreground))]" : "text-[hsl(var(--user-msg-fg))]"}`}>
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
  const composer = useComposerBridge(sessionId)
  const [downloadingPath, setDownloadingPath] = useState<string | null>(null)
  const artifacts = followup.final_artifacts ?? []

  const downloadArtifact = async (target: string, label: string) => {
    if (downloadingPath) return
    setDownloadingPath(target)
    try {
      await client.sessions.downloadFile(sessionId, target, label)
    } catch {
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
          {followup.suggestions.map((suggestion) => (
            <button
              key={suggestion}
              type="button"
              disabled={isViewer}
              onClick={() => {
                composer.appendText(suggestion, true)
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
