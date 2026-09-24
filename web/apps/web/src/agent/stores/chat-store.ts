import { create } from "zustand"
import {
  contextProjectionData,
  latestPostChatFollowup,
  reconcileHistoricalUserTurns,
  reconcileOptimisticUserTurns,
  shouldApplySnapshot,
  type SessionQueueSnapshot,
  userFacingErrorText,
} from "@blade-hq/agent-client"
import type { AskUserAnswerData } from "../components/chat/AskUserQuestionBlock"
import { formatToolName } from "../components/chat/display-utils"
import { normalizeMessageContent } from "../lib/chat"
import type { ChatMessage, CompactionInfo, MessageContent, ToolCallInfo } from "../schemas/message"
import type {
  ContentBlock,
  PatchEnvelope,
  TurnProjection,
} from "../schemas/projection"
import { createClientActions, type ClientAwareState } from "./client-aware"
import { useUiStore } from "./ui-store"

let _getActiveSessionId: (() => string | null) | null = null

export function setChatStoreSessionAccessor(fn: () => string | null) {
  _getActiveSessionId = fn
}

export interface AgentLoopInfo {
  toolCallId: string
  description: string
  status: "running" | "done" | "error" | "cancelled" | "awaiting_answer"
  /** 若该 loop 是某个工作流步骤 fork 出来的,这里是那次 workflow:run 的 tool_call_id
   * (WorkflowRunBlock 按它聚合子智能体卡)。普通子智能体没有此字段。 */
  workflowRunId?: string
}

/** 「工作流运行块」的一条时间线条目:一个步骤,或一行日志/输出。
 * 来源是后端流式解析 stdout 后推的 workflow:step / workflow:log 事件。 */
export type WorkflowRunEntry =
  | { kind: "step"; stepId: string; desc: string; stepKind: string }
  | { kind: "log"; text: string }

export interface WorkflowRunState {
  runId: string
  /** 触发它的 workflow:run 工具调用 id——WorkflowRunBlock 用它把块和这次运行对上。 */
  toolCallId: string | null
  name: string
  status: "running" | "done" | "error" | "cancelled"
  entries: WorkflowRunEntry[]
}

export interface ActiveCompactionState extends CompactionInfo {
  turn_id: string
  status: "streaming" | "completed" | "paused" | "failed" | "interrupted"
}

interface ChatState extends ClientAwareState {
  turns: Record<string, TurnProjection[]>
  messages: Record<string, ChatMessage[]>
  askAnswers: Record<string, Record<string, AskUserAnswerData>>
  isStreaming: Record<string, boolean>
  acceptedRunVersion: Record<string, number>
  /** 仅实时成功的 update_plan 递增；历史 setTurns 不改变。 */
  planRevealRevision: Record<string, number>
  agentLoops: Record<string, Record<string, AgentLoopInfo>>
  workflowRuns: Record<string, Record<string, WorkflowRunState>>
  activeCompactions: Record<string, ActiveCompactionState | null>
  pendingCompactions: Record<string, boolean>
  /**
   * 每个会话的服务端等待消息队列快照；没有快照时读取方兜底 EMPTY_SESSION_QUEUE。
   * 只由服务端快照驱动，客户端不在这里做乐观增删（revision 门控见 setQueueSnapshot）。
   */
  queues: Record<string, SessionQueueSnapshot>

  addUserMessage: (
    sessionId: string,
    content: MessageContent,
    clientRequestId?: string,
  ) => void
  removeOptimisticUserMessages: (sessionId: string, clientRequestIds?: string[]) => void
  setQueueSnapshot: (sessionId: string, snapshot: SessionQueueSnapshot) => void
  clearQueue: (sessionId: string) => void
  setTurns: (sessionId: string, turns: TurnProjection[]) => void
  upsertTurn: (sessionId: string, turn: TurnProjection) => void
  applyTurnPatch: (sessionId: string, patch: PatchEnvelope) => boolean
  addErrorMessage: (sessionId: string, content: string) => void
  markInterrupted: (sessionId: string) => void
  markFailed: (sessionId: string) => void
  setStreaming: (sessionId: string, streaming: boolean) => void
  markBackendRunStarted: (sessionId: string) => void
  markPlanUpdatedLive: (sessionId: string) => void
  setCompactionPending: (sessionId: string, pending: boolean) => void
  setAskAnswers: (sessionId: string, answers: Record<string, AskUserAnswerData>) => void
  applyWorkflowEvent: (sessionId: string, type: string, payload: Record<string, unknown>) => void
  clearMessages: (sessionId: string) => void
}

function parseAgentDescription(argumentsJson: string): string {
  try {
    return JSON.parse(argumentsJson)?.description ?? "子智能体"
  } catch {
    return "子智能体"
  }
}

function inferLoopStatusFromMessages(messages: ChatMessage[]): AgentLoopInfo["status"] {
  const toolCalls = messages.flatMap((message) => message.tool_calls ?? [])
  if (messages.some((message) => message.status === "streaming")) return "running"
  if (toolCalls.some((toolCall) => toolCall.status === "awaiting_answer")) return "awaiting_answer"
  if (toolCalls.some((toolCall) => toolCall.status === "error")) return "error"
  if (toolCalls.some((toolCall) => toolCall.status === "cancelled")) return "cancelled"
  if (toolCalls.some((toolCall) => toolCall.status === "pending")) return "running"
  return "done"
}

function inferLoopStatusFromTurns(turns: TurnProjection[], messages: ChatMessage[]): AgentLoopInfo["status"] {
  const messageStatus = inferLoopStatusFromMessages(messages)
  if (messageStatus === "awaiting_answer") return messageStatus
  const latestAgentNotification = [...turns]
    .reverse()
    .flatMap((turn) => turn.blocks)
    .find((block) => {
      if (block.type !== "system_notification" || !isRecord(block.content)) return false
      return block.content.notification_type === "agent:start" || block.content.notification_type === "agent:end"
    })
  if (
    latestAgentNotification?.type === "system_notification" &&
    isRecord(latestAgentNotification.content)
  ) {
    const notificationType = latestAgentNotification.content.notification_type
    const status = latestAgentNotification.content.status
    if (notificationType === "agent:start" || status === "running") return "running"
    if (status === "error") return "error"
    if (status === "cancelled") return "cancelled"
  }
  return messageStatus
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export { latestPostChatFollowup }

export function parentForkToolCallIdFromTurn(turn: TurnProjection): string | null {
  if (typeof turn.parent_fork_tool_call_id === "string" && turn.parent_fork_tool_call_id.length > 0) {
    return turn.parent_fork_tool_call_id
  }
  for (const block of turn.blocks) {
    if (block.type !== "system_notification" || !isRecord(block.content)) continue
    const metadata = block.content.metadata
    if (!isRecord(metadata)) continue
    const parentId = metadata.parent_fork_tool_call_id
    if (typeof parentId === "string" && parentId.length > 0) return parentId
  }
  return null
}

function buildMessageContent(turn: TurnProjection): MessageContent {
  const textBlocks = turn.blocks.filter((block) => block.type === "text")
  if (textBlocks.length === 0) return ""
  if (textBlocks.length === 1) return normalizeMessageContent(textBlocks[0].content)
  return textBlocks
    .map((block) => {
      if (typeof block.content === "string") return block.content
      return JSON.stringify(block.content)
    })
    .join("")
}

function workspaceNotificationContent(turn: TurnProjection): string {
  const block = turn.blocks.find(
    (candidate) =>
      candidate.type === "system_notification" &&
      isRecord(candidate.content) &&
      candidate.content.notification_type === "workspace_change",
  )
  if (!block || !isRecord(block.content)) return ""
  const title = typeof block.content.title === "string" ? block.content.title.trim() : ""
  const detail = typeof block.content.detail === "string" ? block.content.detail.trim() : ""
  return [title ? `**${title}**` : "", detail].filter(Boolean).join("\n\n")
}

function askUserAnswerContent(turn: TurnProjection): string | null {
  const answerBlock = turn.blocks.find((block) => block.type === "ask_user_answer")
  if (!answerBlock || !isRecord(answerBlock.content)) return null
  const answer = answerBlock.content.answer
  return typeof answer === "string" && answer.trim().length > 0 ? answer : null
}

function buildReasoning(turn: TurnProjection): string | undefined {
  const thinking = turn.blocks
    .filter((block) => block.type === "thinking")
    .map((block) => (typeof block.content === "string" ? block.content : JSON.stringify(block.content)))
    .filter(Boolean)
  if (thinking.length === 0) return undefined
  return thinking.join("\n\n")
}

function isModeChangeContent(value: unknown): value is { from: string; to: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { from?: unknown }).from === "string" &&
    typeof (value as { to?: unknown }).to === "string"
  )
}

function extractModeFromBlocks(blocks: ContentBlock[]): "planning" | "executing" | null {
  const modeBlock = blocks.find((block) => block.type === "mode_change")
  if (modeBlock && isModeChangeContent(modeBlock.content)) {
    return modeBlock.content.to === "planning" || modeBlock.content.to === "executing"
      ? modeBlock.content.to
      : null
  }
  return null
}

function projectionToMessage(turn: TurnProjection): ChatMessage | null {
  if (turn.kind === "context") {
    const context = contextProjectionData(turn)
    if (!context) return null
    return {
      role: "assistant",
      content: "",
      kind: "context",
      context,
      loop_name: turn.loop_id,
      entry_id: turn.turn_id,
      status: turn.status,
    }
  }
  if (turn.kind === "compaction" && turn.compaction_id) {
    return {
      role: "assistant",
      content: turn.summary_preview ?? "",
      kind: "compaction",
      loop_name: turn.loop_id,
      entry_id: turn.turn_id,
      status: turn.status,
      compaction: {
        compaction_id: turn.compaction_id,
        summary_preview: turn.summary_preview,
        summary_full: turn.summary_full,
        archived_count: turn.archived_count,
        archived_files: turn.archived_files,
        archived_tool_calls: turn.archived_tool_calls,
        tokens_before: turn.tokens_before,
        tokens_after: turn.tokens_after,
        saved_ratio: turn.saved_ratio,
        trigger: turn.trigger,
        failure_reason: turn.failure_reason,
        fallback_applied: turn.fallback_applied,
      },
    }
  }

  const planningBlock = turn.blocks.find(
    (block) =>
      block.type === "mode_change" ||
      block.type === "plan_status",
  )
  if (planningBlock) {
    if (planningBlock.type === "plan_status") {
      return {
        role: "tool",
        content:
          typeof planningBlock.content === "string"
            ? planningBlock.content
            : JSON.stringify(planningBlock.content ?? {}, null, 2),
        kind: "plan_status",
        loop_name: turn.loop_id,
        entry_id: turn.turn_id,
        status: turn.status,
      }
    }
    return {
      role: "assistant",
      content:
        planningBlock.type === "mode_change"
          ? typeof planningBlock.content === "string"
            ? planningBlock.content
            : JSON.stringify(planningBlock.content ?? {})
          : "",
      kind: planningBlock.type,
      loop_name: turn.loop_id,
      entry_id: turn.turn_id,
      status: turn.status,
    }
  }

  const askAnswer = askUserAnswerContent(turn)
  if (askAnswer !== null) {
    return {
      role: "user",
      content: askAnswer,
      blocks: turn.blocks,
      loop_name: turn.loop_id,
      entry_id: turn.turn_id,
      status: turn.status,
      ...(typeof turn.duration_ms === "number" ? { duration_ms: turn.duration_ms } : {}),
      ...(turn.started_at ? { timestamp: turn.started_at } : {}),
    }
  }

  const content = buildMessageContent(turn) || workspaceNotificationContent(turn)
  const reasoning = buildReasoning(turn)
  const toolCalls: ToolCallInfo[] | undefined =
    turn.tool_calls.length > 0
      ? turn.tool_calls.map((toolCall) => ({
          id: toolCall.id,
          name: toolCall.tool_name,
          display_name: toolCall.display_name,
          arguments: toolCall.arguments,
          result: toolCall.result ?? undefined,
          pending_question_ref: toolCall.pending_question_ref ?? undefined,
          status:
            toolCall.status === "pending" ||
            toolCall.status === "awaiting_answer" ||
            toolCall.status === "done" ||
            toolCall.status === "error" ||
            toolCall.status === "cancelled"
              ? toolCall.status
              : "pending",
          ...(typeof toolCall.duration_ms === "number" ? { duration_ms: toolCall.duration_ms } : {}),
        }))
      : undefined

  if (turn.role === "system" && !content && !toolCalls?.length) {
    return null
  }

  return {
    role: turn.role === "system" ? "assistant" : turn.role,
    content,
    blocks: turn.blocks,
    ...(reasoning ? { reasoning } : {}),
    ...(toolCalls ? { tool_calls: toolCalls } : {}),
    loop_name: turn.loop_id,
    entry_id: turn.turn_id,
    status: turn.status,
    ...(typeof turn.duration_ms === "number" ? { duration_ms: turn.duration_ms } : {}),
    ...(turn.started_at ? { timestamp: turn.started_at } : {}),
    ...(turn.memory_refs?.length ? { memory_refs: turn.memory_refs } : {}),
  }
}

const messageProjectionCache = new WeakMap<TurnProjection, ChatMessage | null>()

function cachedProjectionToMessage(turn: TurnProjection): ChatMessage | null {
  if (messageProjectionCache.has(turn)) {
    return messageProjectionCache.get(turn) ?? null
  }
  const message = projectionToMessage(turn)
  messageProjectionCache.set(turn, message)
  return message
}

/** workflow:run 工具在 LLM 线上的实际名字是 `workflow__run`(provider 名与工具名
 * 过 LLM 层时用双下划线拼接——冒号不合 LLM 工具名规范),内部锚点仍是 `workflow:run`。
 * 两种都认,别用 formatToolName(它会把两种都归一成认不出的形状)。 */
export function isWorkflowRunToolName(name: string): boolean {
  return name === "workflow:run" || name === "workflow__run"
}

/** 工作流步骤 fork 没有可解析参数的父 Agent 工具调用,描述取自该 loop 的 agent:start
 * 系统通知 metadata.description(与老 #1841 的 loopDescriptionFromTurn 同源)。 */
function workflowLoopDescription(loopTurns: TurnProjection[]): string {
  for (const turn of loopTurns) {
    for (const block of turn.blocks) {
      if (block.type !== "system_notification" || !isRecord(block.content)) continue
      if (block.content.notification_type !== "agent:start") continue
      const meta = block.content.metadata
      const fromMeta = isRecord(meta) && typeof meta.description === "string" ? meta.description : ""
      const direct = typeof block.content.description === "string" ? block.content.description : ""
      const desc = (fromMeta || direct).trim()
      if (desc) return desc
    }
  }
  return "工作流步骤"
}

function rebuildAgentLoops(
  turns: TurnProjection[],
  messages: ChatMessage[],
): Record<string, AgentLoopInfo> {
  const childLoopNames = [...new Set(turns.map((turn) => turn.loop_id).filter((name) => name !== "root"))]
  if (childLoopNames.length === 0) return {}

  const rootToolCalls = messages
    .filter((message) => message.role === "assistant" && (message.loop_name ?? "root") === "root")
    .flatMap((message) => message.tool_calls ?? [])
  const agentToolCalls = rootToolCalls.filter((toolCall) => formatToolName(toolCall.name) === "Agent")
  // 工作流步骤 fork 的 parent_fork_tool_call_id 指向这次 workflow:run 工具调用(不是 Agent
  // 工具),现役配对逻辑认不出会把它整条丢弃——这里单独认出、合成条目喂 AgentLoopBlock。
  // 用原始 name:formatToolName 会把 "workflow:run" 归一成 "run"。
  const workflowRunToolCallIds = new Set(
    rootToolCalls.filter((toolCall) => isWorkflowRunToolName(toolCall.name)).map((toolCall) => toolCall.id),
  )

  const loops: Record<string, AgentLoopInfo> = {}
  const agentToolCallsById = new Map(agentToolCalls.map((toolCall) => [toolCall.id, toolCall]))
  const explicitParentToolCallIds = new Set(
    turns.map(parentForkToolCallIdFromTurn).filter((id): id is string => id !== null),
  )
  const usedToolCallIds = new Set<string>()
  for (const loopName of childLoopNames) {
    const loopMessages = messages.filter((message) => (message.loop_name ?? "root") === loopName)
    const loopTurns = turns.filter((turn) => turn.loop_id === loopName)
    const parentToolCallId = loopTurns.map(parentForkToolCallIdFromTurn).find(Boolean)
    if (parentToolCallId && workflowRunToolCallIds.has(parentToolCallId)) {
      // 合成 toolCallId = loopName,与 WorkflowRunBlock 里 synthToolCall(loopName).id 对上;
      // 不消耗真 Agent 工具调用池。
      loops[loopName] = {
        toolCallId: loopName,
        description: workflowLoopDescription(loopTurns),
        status: inferLoopStatusFromTurns(loopTurns, loopMessages),
        workflowRunId: parentToolCallId,
      }
      continue
    }
    const explicitToolCall =
      parentToolCallId && !usedToolCallIds.has(parentToolCallId)
        ? (agentToolCallsById.get(parentToolCallId) ?? null)
        : null
    const fallbackToolCall =
      explicitToolCall === null
        ? agentToolCalls.find(
            (toolCall) => !usedToolCallIds.has(toolCall.id) && !explicitParentToolCallIds.has(toolCall.id),
          )
        : null
    const toolCall = explicitToolCall ?? fallbackToolCall
    if (!toolCall) continue
    usedToolCallIds.add(toolCall.id)
    loops[loopName] = {
      toolCallId: toolCall.id,
      description: parseAgentDescription(toolCall.arguments),
      status: inferLoopStatusFromTurns(loopTurns, loopMessages),
    }
  }
  return loops
}

function applyPlanningSideEffects(sessionId: string, turns: TurnProjection[]) {
  const latestMode = [...turns]
    .reverse()
    .map((turn) => extractModeFromBlocks(turn.blocks))
    .find((mode): mode is "planning" | "executing" => mode !== null)
  if (latestMode !== "planning") return
  if (_getActiveSessionId?.() !== sessionId) return
  const ui = useUiStore.getState()
  ui.setActiveRightTab("situation")
  ui.setRightPanelCollapsed(false)
}

function materialize(turns: TurnProjection[]) {
  const projectedMessages = turns
    .map(cachedProjectionToMessage)
    .filter((message): message is ChatMessage => message !== null)
  const messages = projectedMessages
    .filter((message, index, allMessages) => {
      if (!message.blocks?.some((block) => block.type === "ask_user_answer")) return true
      const next = allMessages[index + 1]
      return !(next?.role === "user" && next.content === message.content)
    })
  const activeCompaction = [...turns]
    .reverse()
    .find(
      (turn): turn is TurnProjection =>
        turn.kind === "compaction" && turn.status === "streaming" && typeof turn.compaction_id === "string",
    )
  return {
    messages,
    agentLoops: rebuildAgentLoops(turns, projectedMessages),
    activeCompaction: activeCompaction
      ? {
          turn_id: activeCompaction.turn_id,
          status: activeCompaction.status,
          compaction_id: activeCompaction.compaction_id!,
          summary_preview: activeCompaction.summary_preview,
          summary_full: activeCompaction.summary_full,
          archived_count: activeCompaction.archived_count,
          archived_files: activeCompaction.archived_files,
          archived_tool_calls: activeCompaction.archived_tool_calls,
          tokens_before: activeCompaction.tokens_before,
          tokens_after: activeCompaction.tokens_after,
          saved_ratio: activeCompaction.saved_ratio,
          trigger: activeCompaction.trigger,
          failure_reason: activeCompaction.failure_reason,
          fallback_applied: activeCompaction.fallback_applied,
        }
      : null,
  }
}

const ERROR_ANCHOR_PREFIX = "error-anchor:"

function orderTurns(turns: TurnProjection[]) {
  for (let index = 1; index < turns.length; index += 1) {
    if (turns[index - 1].sequence > turns[index].sequence) {
      return [...turns].sort((left, right) => left.sequence - right.sequence)
    }
  }
  return turns
}

function areAgentLoopsEqual(
  left: Record<string, AgentLoopInfo> | undefined,
  right: Record<string, AgentLoopInfo>,
) {
  if (!left) return Object.keys(right).length === 0
  const leftEntries = Object.entries(left)
  const rightKeys = Object.keys(right)
  if (leftEntries.length !== rightKeys.length) return false
  return leftEntries.every(([key, value]) => {
    const next = right[key]
    return (
      next !== undefined &&
      value.toolCallId === next.toolCallId &&
      value.description === next.description &&
      value.status === next.status &&
      value.workflowRunId === next.workflowRunId
    )
  })
}

function updateSessionState(state: ChatState, sessionId: string, turns: TurnProjection[]) {
  const orderedTurns = orderTurns(turns)
  const { messages, agentLoops, activeCompaction } = materialize(orderedTurns)
  const stableAgentLoops = areAgentLoopsEqual(state.agentLoops[sessionId], agentLoops)
    ? state.agentLoops[sessionId]
    : agentLoops
  applyPlanningSideEffects(sessionId, orderedTurns)
  // addErrorMessage 注入的 role==="error" 不在 turns 里，默认会被 materialize 抹掉。
  // 给每条 error 打上 turn_id 锚点（见 addErrorMessage），只保留锚点命中当前最后一个 turn 的 error：
  //   - upsertTurn/applyTurnPatch 推进同一 turn：锚点仍命中 → 错误气泡保留
  //   - 用户发新消息（addUserMessage 追加 user turn）：最后一个 turn 变化 → 旧错误自动丢弃
  //   - session rewind 到更早 checkpoint：锚点的 turn 已不在列表 → 旧错误自动丢弃
  //   - 重连/reload 同一 session：最后一个 turn 仍是那个 failed turn → 错误气泡保留
  const lastTurnId = orderedTurns[orderedTurns.length - 1]?.turn_id ?? null
  const preservedErrors = lastTurnId
    ? (state.messages[sessionId] ?? []).filter(
        (m) =>
          m.role === "error" &&
          typeof m.entry_id === "string" &&
          m.entry_id.startsWith(`${ERROR_ANCHOR_PREFIX}${lastTurnId}:`),
      )
    : []
  const turnById = new Map(orderedTurns.map((turn) => [turn.turn_id, turn]))
  const messagesWithRenderIds = messages.map((message) => {
    if (!message.entry_id) return message
    const renderId = turnById.get(message.entry_id)?.client_render_id
    return renderId ? { ...message, render_id: renderId } : message
  })
  const latestTurn = orderedTurns[orderedTurns.length - 1]
  const historyError =
    latestTurn?.status === "failed" && latestTurn.error_message ? userFacingErrorText(latestTurn.error_message) : null
  const errorMessages = historyError
    ? preservedErrors.some((message) => message.content === historyError)
      ? preservedErrors
      : [{ role: "error" as const, content: historyError, loop_name: "root", entry_id: `${ERROR_ANCHOR_PREFIX}${lastTurnId}:0` }]
    : preservedErrors
  const mergedMessages = [...messagesWithRenderIds, ...errorMessages]
  return {
    turns: { ...state.turns, [sessionId]: orderedTurns },
    messages: { ...state.messages, [sessionId]: mergedMessages },
    agentLoops: { ...state.agentLoops, [sessionId]: stableAgentLoops ?? agentLoops },
    activeCompactions: { ...state.activeCompactions, [sessionId]: activeCompaction },
  }
}

function preserveLocalTurnMetadata(
  next: TurnProjection,
  previous: TurnProjection | undefined,
): TurnProjection {
  if (!previous) return next
  const memoryRefs = next.memory_refs?.length ? next.memory_refs : previous.memory_refs
  const clientRenderId = next.client_render_id ?? previous.client_render_id
  if (memoryRefs === next.memory_refs && clientRenderId === next.client_render_id) return next
  return {
    ...next,
    ...(memoryRefs?.length ? { memory_refs: memoryRefs } : {}),
    ...(clientRenderId ? { client_render_id: clientRenderId } : {}),
  }
}

export const useChatStore = create<ChatState>()((set) => ({
  ...createClientActions(set),
  turns: {},
  messages: {},
  askAnswers: {},
  isStreaming: {},
  acceptedRunVersion: {},
  planRevealRevision: {},
  agentLoops: {},
  workflowRuns: {},
  activeCompactions: {},
  pendingCompactions: {},
  queues: {},

  addUserMessage: (sessionId, content, clientRequestId) => {
    set((state) => {
      const existing = state.turns[sessionId] ?? []
      const turnId = `local-user-${clientRequestId ?? Date.now()}`
      const optimisticTurn: TurnProjection = {
        id: turnId,
        sequence: Math.max(0, ...existing.map((turn) => turn.sequence)) + 1,
        turn_id: turnId,
        // 乐观态就自赋，跟服务端确认后 reconcileUserTurns 补上的
        // client_render_id（= 乐观 turn 自己的 turn_id）保持同一个值，
        // 消费方才能拿它当"确认前后不变"的稳定标识使用。
        client_render_id: turnId,
        loop_id: "root",
        role: "user",
        status: "streaming",
        blocks: [{ type: "text", content }],
        tool_calls: [],
        model: null,
        usage: null,
        duration_ms: 0,
      }
      return updateSessionState(state, sessionId, [...existing, optimisticTurn])
    })
  },

  removeOptimisticUserMessages: (sessionId, clientRequestIds) => {
    set((state) => {
      const existing = state.turns[sessionId] ?? []
      const cancelledTurnIds = clientRequestIds?.length
        ? new Set(clientRequestIds.map((requestId) => `local-user-${requestId}`))
        : null
      const retained = existing.filter(
        (turn) =>
          turn.role !== "user" ||
          !turn.turn_id.startsWith("local-user-") ||
          (cancelledTurnIds !== null && !cancelledTurnIds.has(turn.turn_id)),
      )
      if (retained.length === existing.length) return state
      return updateSessionState(state, sessionId, retained)
    })
  },

  setQueueSnapshot: (sessionId, snapshot) => {
    set((state) => {
      // revision 门控只在 agent-client 的 shouldApplySnapshot 里判定一次：
      // 乱序到达的旧快照不覆盖新状态，会话身份不符的快照直接丢弃。
      if (!shouldApplySnapshot(state.queues[sessionId], snapshot)) return state
      return { queues: { ...state.queues, [sessionId]: snapshot } }
    })
  },

  clearQueue: (sessionId) => {
    set((state) => {
      if (!(sessionId in state.queues)) return state
      const { [sessionId]: _dropped, ...restQueues } = state.queues
      return { queues: restQueues }
    })
  },

  setTurns: (sessionId, turns) => {
    set((state) => {
      const previousTurns = state.turns[sessionId] ?? []
      const reconciledTurns = reconcileHistoricalUserTurns(previousTurns, turns)
      const previousById = new Map(previousTurns.map((turn) => [turn.turn_id, turn]))
      const mergedTurns = reconciledTurns.map((turn) =>
        preserveLocalTurnMetadata(turn, previousById.get(turn.turn_id)),
      )
      return updateSessionState(state, sessionId, mergedTurns)
    })
  },

  upsertTurn: (sessionId, turn) => {
    set((state) => {
      let existing = [...(state.turns[sessionId] ?? [])]
      const [nextTurn] = reconcileOptimisticUserTurns(existing, [turn])
      const claimedOptimisticId = nextTurn.client_render_id
      if (claimedOptimisticId?.startsWith("local-user-")) {
        existing = existing.filter(
          (item) => item.turn_id !== claimedOptimisticId,
        )
      }
      const index = existing.findIndex((item) => item.turn_id === nextTurn.turn_id)
      if (index >= 0) {
        existing[index] = preserveLocalTurnMetadata(nextTurn, existing[index])
      } else {
        existing.push(nextTurn)
      }
      return updateSessionState(state, sessionId, existing)
    })
  },

  applyTurnPatch: (sessionId, patch) => {
    let applied = false
    set((state) => {
      const turn = patch.data.turn
      if (!turn) return state

      const existing = [...(state.turns[sessionId] ?? [])]
      const index = existing.findIndex((item) => item.turn_id === turn.turn_id)
      const lastSequence = index >= 0 ? existing[index].sequence : null
      if (lastSequence !== null && patch.sequence <= lastSequence) {
        return state
      }

      const [nextTurn] = reconcileOptimisticUserTurns(existing, [{
        ...turn,
        sequence: patch.sequence,
      }])
      const claimedOptimisticId = nextTurn.client_render_id
      if (claimedOptimisticId?.startsWith("local-user-")) {
        const optimisticIndex = existing.findIndex(
          (item) => item.turn_id === claimedOptimisticId,
        )
        if (optimisticIndex >= 0) existing.splice(optimisticIndex, 1)
      }
      const nextIndex = existing.findIndex((item) => item.turn_id === nextTurn.turn_id)
      applied = true
      if (nextIndex >= 0) {
        existing[nextIndex] = preserveLocalTurnMetadata(nextTurn, existing[nextIndex])
      } else {
        existing.push(nextTurn)
      }
      return {
        ...updateSessionState(state, sessionId, existing),
      }
    })
    return applied
  },

  addErrorMessage: (sessionId, content) => {
    set((state) => {
      const turns = state.turns[sessionId] ?? []
      const anchorTurnId = turns[turns.length - 1]?.turn_id ?? null
      // 用 entry_id 携带 turn_id 锚点，updateSessionState 据此决定错误气泡去留
      const entry_id = anchorTurnId
        ? `${ERROR_ANCHOR_PREFIX}${anchorTurnId}:0`
        : undefined
      const current = state.messages[sessionId] ?? []
      if (current.some((message) =>
        message.role === "error" && message.entry_id === entry_id && message.content === content
      )) return state
      // 同一锚点只保留最新一条错误（与 agent-client addErrorMessage 一致）
      const others = entry_id
        ? current.filter((message) => !(message.role === "error" && message.entry_id === entry_id))
        : current
      return {
        messages: {
          ...state.messages,
          [sessionId]: [...others, { role: "error", content, loop_name: "root", entry_id }],
        },
      }
    })
  },

  markInterrupted: (sessionId) => {
    set((state) => {
      const turns = (state.turns[sessionId] ?? []).map((turn) => {
        if (turn.status !== "streaming") return turn
        return {
          ...turn,
          status: "interrupted" as const,
          tool_calls: turn.tool_calls.map((toolCall) =>
            toolCall.status === "pending" || toolCall.status === "awaiting_answer"
              ? { ...toolCall, status: "cancelled" as const }
              : toolCall,
          ),
        }
      })
      return {
        ...updateSessionState(state, sessionId, turns),
      }
    })
  },

  markFailed: (sessionId) => {
    set((state) => {
      const turns = (state.turns[sessionId] ?? []).map((turn) => {
        if (turn.status !== "streaming") return turn
        return {
          ...turn,
          status: "failed" as const,
          tool_calls: turn.tool_calls.map((toolCall) =>
            toolCall.status === "pending" || toolCall.status === "awaiting_answer"
              ? { ...toolCall, status: "error" as const }
              : toolCall,
          ),
        }
      })
      return {
        ...updateSessionState(state, sessionId, turns),
      }
    })
  },

  setStreaming: (sessionId, streaming) => {
    set((state) => ({
      isStreaming: { ...state.isStreaming, [sessionId]: streaming },
    }))
  },

  markBackendRunStarted: (sessionId) => {
    set((state) => ({
      acceptedRunVersion: {
        ...state.acceptedRunVersion,
        [sessionId]: (state.acceptedRunVersion[sessionId] ?? 0) + 1,
      },
    }))
  },

  markPlanUpdatedLive: (sessionId) => {
    set((state) => ({
      planRevealRevision: {
        ...state.planRevealRevision,
        [sessionId]: (state.planRevealRevision[sessionId] ?? 0) + 1,
      },
    }))
  },

  setCompactionPending: (sessionId, pending) => {
    set((state) => ({
      pendingCompactions: { ...state.pendingCompactions, [sessionId]: pending },
    }))
  },

  setAskAnswers: (sessionId, answers) => {
    set((state) => ({
      askAnswers: {
        ...state.askAnswers,
        [sessionId]: answers,
      },
    }))
  },

  applyWorkflowEvent: (sessionId, type, payload) => {
    const runId = String(payload.workflow_run_id ?? "").trim()
    if (!runId) return
    set((state) => {
      const sessionRuns = state.workflowRuns[sessionId] ?? {}
      const existing = sessionRuns[runId]
      const asText = (value: unknown) => (typeof value === "string" ? value : "")
      let next: WorkflowRunState
      if (type === "workflow:run:start") {
        next = {
          runId,
          toolCallId: typeof payload.tool_call_id === "string" ? payload.tool_call_id : null,
          name: asText(payload.name) || runId,
          status: "running",
          // start 到达 = 事件流从头开始:重连 replay 会把整个 buffer(含 start 与
          // 全部 step/log)原样重放,保留旧 entries 再逐条 append 会让时间线每次
          // 重连翻一倍。清空重建天然幂等;host 保证 start 先于 step 发出。
          entries: [],
        }
      } else {
        // step / log / end 都可能先于 start 到(理论上不会,但防御),缺就补一个占位 run
        const base: WorkflowRunState = existing ?? {
          runId,
          toolCallId: null,
          name: runId,
          status: "running",
          entries: [],
        }
        if (type === "workflow:step") {
          next = {
            ...base,
            entries: [
              ...base.entries,
              {
                kind: "step",
                stepId: asText(payload.step_id),
                desc: asText(payload.desc),
                stepKind: asText(payload.kind) || "step",
              },
            ],
          }
        } else if (type === "workflow:log") {
          next = { ...base, entries: [...base.entries, { kind: "log", text: asText(payload.text) }] }
        } else if (type === "workflow:run:end") {
          const status = asText(payload.status)
          next = {
            ...base,
            status:
              status === "done" || status === "error" || status === "cancelled" ? status : "done",
          }
        } else {
          return state
        }
      }
      return {
        workflowRuns: {
          ...state.workflowRuns,
          [sessionId]: { ...sessionRuns, [runId]: next },
        },
      }
    })
  },

  clearMessages: (sessionId) => {
    set((state) => {
      const { [sessionId]: _turns, ...restTurns } = state.turns
      const { [sessionId]: _messages, ...restMessages } = state.messages
      const { [sessionId]: _answers, ...restAnswers } = state.askAnswers
      const { [sessionId]: _loops, ...restLoops } = state.agentLoops
      const { [sessionId]: _workflowRuns, ...restWorkflowRuns } = state.workflowRuns
      const { [sessionId]: _compaction, ...restCompactions } = state.activeCompactions
      const { [sessionId]: _pendingCompaction, ...restPendingCompactions } =
        state.pendingCompactions
      const { [sessionId]: _acceptedRunVersion, ...restAcceptedRunVersions } =
        state.acceptedRunVersion
      const { [sessionId]: _planRevealRevision, ...restPlanRevealRevisions } =
        state.planRevealRevision
      const { [sessionId]: _queue, ...restQueues } = state.queues
      return {
        turns: restTurns,
        messages: restMessages,
        askAnswers: restAnswers,
        agentLoops: restLoops,
        workflowRuns: restWorkflowRuns,
        activeCompactions: restCompactions,
        pendingCompactions: restPendingCompactions,
        acceptedRunVersion: restAcceptedRunVersions,
        planRevealRevision: restPlanRevealRevisions,
        queues: restQueues,
      }
    })
  },
}))
