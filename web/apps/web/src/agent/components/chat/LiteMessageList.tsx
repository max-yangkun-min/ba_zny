import { useVirtualizer } from "@tanstack/react-virtual"
import { ArrowRight, Download, ExternalLink, FileText } from "lucide-react"
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef } from "react"
import { getAuthedUrl } from "../../api/client"
import {
  extractTextAttachments,
  getTextContent,
  normalizeMessageContent,
} from "../../lib/chat"
import { getSessionFilePath } from "../../lib/session-file-preview"
import type { ChatMessage, ToolCallInfo } from "../../schemas/message"
import type { PostChatFollowup } from "../../schemas/projection"
import { useChatStore } from "../../stores/chat-store"
import { useUiBridgeStore } from "../../stores/ui-bridge-store"
import type { AskUserAnswerData } from "./AskUserQuestionBlock"
import { isErrorMessage, isUserMessage } from "./UserMessageBubble"
import {
  collectTurnMessages,
  getPersistentAskUserQuestions,
  toolCallAnswered,
} from "./assistant-turn-questions"
import { buildMessageListBlocks } from "./message-list-blocks"
import { getToolDescription, getToolTone } from "./display-utils"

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
}

type FollowupRow = {
  type: "followup"
  key: string
  followup: PostChatFollowup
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

type LiteRow = TextRow | FollowupRow | QuestionRow | ToolDescriptionRow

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
}: {
  messages: ChatMessage[]
  followup: PostChatFollowup | null
  sessionMessages?: ChatMessage[]
  agentLoops?: Record<string, { toolCallId: string }>
}): LiteRow[] {
  const blocks = buildMessageListBlocks({
    messages,
    agentLoopNames: new Set(),
    sessionIsStreaming: false,
  })
  const rows: LiteRow[] = []

  for (const block of blocks) {
    let row: TextRow | null = null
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
        const text = role === "user" ? userMessageText(block.message) : messageText(block.message)
        if (text) {
          row = {
            type: "text",
            key: block.key,
            role,
            text,
            entryIds: block.message.entry_id ? [block.message.entry_id] : [],
          }
        }
      }
    } else if (block.type === "assistant_turn") {
      block.messages.forEach((message, index) => {
        if (
          message.status === "completed" ||
          message.status === "paused" ||
          message.status === "failed" ||
          message.status === "interrupted"
        ) {
          const text = messageText(message)
          if (text) {
            rows.push({
              type: "text",
              key: message.entry_id ?? `${block.key}-assistant-${index}`,
              role: "assistant",
              text,
              entryIds: message.entry_id ? [message.entry_id] : [],
            })
          }
        }
        for (const toolCall of message.tool_calls ?? []) {
          const description = getToolDescription(toolCall)
          if (!description) continue
          rows.push({
            type: "tool-description",
            key: `tool-description-${toolCall.id}`,
            description,
            running: getToolTone(toolCall.status) === "running",
          })
        }
      })
    }

    if (row) rows.push(row)
    if (block.type === "assistant_turn") {
      const turnMessages = collectTurnMessages({
        rootMessages: block.messages,
        sessionMessages,
        agentLoops,
      })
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
  onAnswer,
}: {
  sessionId: string
  messages: ChatMessage[]
  followup: PostChatFollowup | null
  isViewer: boolean
  isLoadingHistory: boolean
  sessionStatus?: string
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  const scrollFrameRef = useRef<number | null>(null)
  const agentLoops = useChatStore((state) => state.agentLoops[sessionId] ?? {})
  const askAnswers = useChatStore((state) => state.askAnswers[sessionId])
  const rows = useMemo(
    () =>
      buildLiteRows({
        messages,
        followup,
        sessionMessages: messages,
        agentLoops,
      }),
    [agentLoops, followup, messages],
  )
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) =>
      rows[index]?.type === "question"
        ? 280
        : rows[index]?.type === "followup"
          ? 150
          : rows[index]?.type === "tool-description"
            ? 42
            : 96,
    getItemKey: (index) => rows[index]?.key ?? index,
    overscan: 4,
  })
  const latestSignature = rows
    .map((row) =>
      row.type === "text"
        ? `${row.key}:${row.text.length}`
        : row.type === "question"
          ? `${row.key}:${row.toolCall.status ?? ""}`
          : row.type === "tool-description"
            ? `${row.key}:${row.running ? 1 : 0}`
          : `${row.key}:${row.followup.suggestions.length}:${row.followup.final_artifacts?.length ?? 0}`,
    )
    .join("|")

  const scrollToLatest = useCallback(() => {
    if (rows.length === 0) return
    if (scrollFrameRef.current != null) cancelAnimationFrame(scrollFrameRef.current)
    scrollFrameRef.current = requestAnimationFrame(() => {
      scrollFrameRef.current = null
      virtualizer.scrollToIndex(rows.length - 1, { align: "end" })
    })
  }, [rows.length, virtualizer])

  useEffect(() => {
    if (!isLoadingHistory && latestSignature && stickToBottomRef.current) scrollToLatest()
  }, [isLoadingHistory, latestSignature, scrollToLatest])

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
          style={{ height: virtualizer.getTotalSize() }}
        >
          {virtualizer.getVirtualItems().map((virtualRow) => {
            const row = rows[virtualRow.index]
            if (!row) return null
            return (
              <div
                key={row.key}
                ref={virtualizer.measureElement}
                data-index={virtualRow.index}
                className="absolute left-0 top-0 w-full pb-5"
                style={{ transform: `translateY(${virtualRow.start}px)` }}
              >
                {row.type === "text" ? (
                  <PlainTextMessage row={row} />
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
                      turnBlocks={row.turnBlocks}
                    />
                  </Suspense>
                ) : row.type === "tool-description" ? (
                  <ToolDescription row={row} />
                ) : (
                  <LiteFollowup
                    sessionId={sessionId}
                    followup={row.followup}
                    isViewer={isViewer}
                  />
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function ToolDescription({ row }: { row: ToolDescriptionRow }) {
  return (
    <div className="flex items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
      <span
        className={`size-1.5 shrink-0 rounded-full bg-current ${row.running ? "animate-pulse" : "opacity-55"}`}
      />
      <span className="truncate">{row.description}</span>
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

function PlainTextMessage({ row }: { row: TextRow }) {
  if (row.role === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[82%] whitespace-pre-wrap break-words rounded-[18px] rounded-br-[6px] border border-[hsl(var(--user-msg-border))] bg-[hsl(var(--user-msg-bg))] px-4 py-3 text-sm leading-6 text-[hsl(var(--user-msg-fg))]">
          {row.text}
        </div>
      </div>
    )
  }

  return (
    <div
      className={`whitespace-pre-wrap break-words text-sm leading-6 ${
        row.role === "error"
          ? "text-[hsl(var(--destructive))]"
          : "text-[hsl(var(--foreground))]"
      }`}
    >
      {row.text}
    </div>
  )
}

function LiteFollowup({
  sessionId,
  followup,
  isViewer,
}: {
  sessionId: string
  followup: PostChatFollowup
  isViewer: boolean
}) {
  const artifacts = followup.final_artifacts ?? []
  return (
    <div className="flex flex-col items-start gap-3">
      {artifacts.length > 0 ? (
        <div className="flex w-full flex-col items-start gap-1.5">
          <div className="text-xs text-[hsl(var(--muted-foreground))]">本轮成果</div>
          {artifacts.map((artifact) =>
            artifact.kind === "link" ? (
              <a
                key={artifact.target}
                href={artifact.target}
                target="_blank"
                rel="noopener noreferrer"
                className="flex w-[320px] max-w-full items-center gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2.5 text-sm hover:bg-[hsl(var(--muted)/0.5)]"
              >
                <ExternalLink size={16} className="shrink-0" />
                <span className="min-w-0 flex-1 truncate">{artifact.label || artifact.target}</span>
              </a>
            ) : (
              <a
                key={artifact.target}
                href={getAuthedUrl(getSessionFilePath(sessionId, artifact.target))}
                download
                className="flex w-[320px] max-w-full items-center gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2.5 text-sm hover:bg-[hsl(var(--muted)/0.5)]"
              >
                <FileText size={16} className="shrink-0" />
                <span className="min-w-0 flex-1 truncate">{artifact.label || artifact.target}</span>
                <Download size={14} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
              </a>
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
              onClick={() =>
                useUiBridgeStore.getState().addDraftAppend(sessionId, suggestion, true)
              }
              className="flex max-w-full items-center gap-2 rounded-xl bg-[hsl(var(--muted)/0.62)] px-3 py-2 text-left text-sm disabled:opacity-60"
            >
              <span>{suggestion}</span>
              <ArrowRight size={14} className="shrink-0" />
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}
