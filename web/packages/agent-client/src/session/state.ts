import { completionNotice } from "../shared/completion-notices"
import type { TopicAssetRef } from "../schemas/topic-assets"
import type { ChatMessage, CompactionInfo, MessageContent, ToolCallInfo } from "../schemas/message"
import { normalizeMessageContent } from "../schemas/message-utils"
import type { ContentBlock, TurnProjection } from "../schemas/projection"
import { contextProjectionData } from "../schemas/context"
import type { ReplaySpeed, ReplayState, SessionInfo, SessionStatus } from "../schemas/session"
import { isRecord } from "../shared/type-guards"
import { hasTurnSandboxOom, OOM_MESSAGE, userFacingErrorText } from "../shared/oom"
import { EMPTY_SESSION_QUEUE, shouldApplySnapshot, type SessionQueueSnapshot } from "./queue"
import {
  applyWorkflowEvent,
  isWorkflowRunToolName,
  rebuildWorkflowRuns,
  workflowAgentStepDescription,
  workflowNameFromArguments,
  type WorkflowRunState,
} from "./workflow"

/** 一次 AskUserQuestion 的用户作答（选项选择 + 自定义输入 + 可选补充）。 */
export interface AskUserAnswerData {
  selections: Record<number, number[]>
  custom: Record<number, string>
  /** 选完选项后的自由补充，空着就是没有。 */
  note?: string
}

export interface AgentLoopInfo {
  toolCallId: string
  description: string
  status: "running" | "done" | "error" | "cancelled" | "awaiting_answer"
  /**
   * 工作流步骤 fork 出来的子回路：触发它的 workflow:run 工具调用 id。这类回路没有可解析参数的
   * 父 Agent 工具调用，toolCallId 用回路名合成。普通子智能体没有此字段。
   */
  workflowRunId?: string
}

export interface ActiveCompactionState extends CompactionInfo {
  turn_id: string
  status: "streaming" | "completed" | "paused" | "failed" | "interrupted"
}

export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "disconnected"

/**
 * 一个会话的完整快照。引用不可变：任何变更都会产生新对象，
 * 满足 React `useSyncExternalStore` / Vue `shallowRef` 的订阅契约。
 */
export interface SessionState {
  activePlan?: import("../schemas/plan").PlanDocument | null
  activeBranchTip?: string | null
  sessionId: string
  /** 服务端投影的原始 turn 列表（按 sequence 有序）。 */
  turns: TurnProjection[]
  /** 由 turns 物化出的聊天消息列表，UI 直接渲染。 */
  messages: ChatMessage[]
  /** 智能体是否正在流式回复。 */
  isStreaming: boolean
  /** 会话状态（running / completed / failed / waiting_for_input / interrupted …）。 */
  status: SessionStatus | null
  /** Latest BA execution terminal, restored from durable lifecycle events independently of message paging. */
  lastRun: { runId: string; status: string; result: unknown } | null
  /** 当前模式（planning / executing），来自 mode_change 事件。 */
  mode: "planning" | "executing" | null
  /** Socket.IO 连接状态（同一 client 下所有会话共享）。 */
  connection: ConnectionStatus
  /** 最近一次运行错误消息（system:error 等）。 */
  errorMessage: string | null
  /** Recoverable preparation problem for this exact unconsumed input. */
  preparationError?: { requestId: string; runId: string; code: string; message: string } | null
  askAnswers: Record<string, AskUserAnswerData>
  agentLoops: Record<string, AgentLoopInfo>
  activeCompaction: ActiveCompactionState | null
  /**
   * 手动整理已被服务端接受、还没收到结束事件。接受应答与真正的开始事件之间有一段准备时间，
   * 这期间输入框也要保持「正在整理」。
   */
  compactionPending: boolean
  /** 回放（演示 / 彩排）状态；不是回放会话时为 null。 */
  replay: ReplaySnapshot | null
  /** 服务端持久化的等待消息队列快照；只在 revision 更新时替换。 */
  queue: SessionQueueSnapshot
  /** 当前身份对这个会话的权限；"viewer" 表示只读（分享链接打开的）。 */
  viewerRole: "owner" | "viewer" | null
  parentSessionId?: string | null
  subagentName?: string | null
  subagentReadonly?: boolean
  /** 工作流运行时间线，按触发它的 workflow:run 工具调用 id 索引（见 workflow.ts）。 */
  workflowRuns: Record<string, WorkflowRunState>
  /** Stable anchor for the next older projected page. */
  nextBefore: string | null
  loadingOlder: boolean
  /** 权威历史窗口每提交一次加一（首屏、运行结束 / 重连对账、定位）。向上翻页不算。 */
  historyRevision: number
  /**
   * timeline 被外部整体改写的次数（rewind、游标失效后的整窗修复、显式重载）。消息导航目录据此
   * 当场作废：旧条目的 entry id 可能已经不在新的 timeline 上。定位换窗口不算改写。
   */
  timelineRevision: number
}

/** 回放会话的快照视图，由服务端的 replay_state 归一化而来。 */
export interface ReplaySnapshot {
  /** 仍在按录制内容走；转自主运行后为 false。 */
  isReplay: boolean
  speed: ReplaySpeed
  sourceSessionId: string | null
  settings?: ReplayState
}

/** 把服务端的 replay_state 归一化成快照；不是回放会话时返回 null。 */
export function toReplaySnapshot(raw: ReplayState | null | undefined): ReplaySnapshot | null {
  if (!raw || !raw.status) return null
  return {
    isReplay: raw.status === "replay",
    speed: raw.speed ?? 1,
    sourceSessionId: raw.source_session_id ?? null,
    ...(raw.mode ? { settings: raw } : {}),
  }
}

/** Session ownership and the child session's write permission are independent. */
export function isReadOnlySession(
  state?: Pick<SessionState, "viewerRole" | "subagentReadonly"> | null,
  detail?: Pick<SessionInfo, "viewer_role" | "subagent_readonly"> | null,
): boolean {
  return state?.viewerRole === "viewer" || state?.subagentReadonly === true ||
    detail?.viewer_role === "viewer" || detail?.subagent_readonly === true
}

export function createInitialSessionState(sessionId: string): SessionState {
  return {
    sessionId,
    activePlan: null,
    activeBranchTip: null,
    turns: [],
    messages: [],
    isStreaming: false,
    status: null,
    mode: null,
    connection: "disconnected",
    errorMessage: null,
    preparationError: null,
    lastRun: null,
    askAnswers: {},
    agentLoops: {},
    activeCompaction: null,
    compactionPending: false,
    replay: null,
    queue: EMPTY_SESSION_QUEUE,
    viewerRole: null,
    workflowRuns: {},
    nextBefore: null,
    loadingOlder: false,
    historyRevision: 0,
    timelineRevision: 0,
  }
}

function parseAgentDescription(argumentsJson: string): string {
  try {
    return JSON.parse(argumentsJson)?.description ?? "子智能体"
  } catch {
    return "子智能体"
  }
}

function normalizedToolName(name: string): string {
  const separatorIndex = name.lastIndexOf(":")
  return separatorIndex >= 0 ? name.slice(separatorIndex + 1) : name
}

function inferLoopStatusFromMessages(messages: ChatMessage[]): AgentLoopInfo["status"] {
  const toolCalls = messages.flatMap((message) => message.tool_calls ?? [])
  if (messages.some((message) => message.status === "streaming")) return "running"
  if (messages.some((message) => message.status === "failed")) return "error"
  if (toolCalls.some((toolCall) => toolCall.status === "awaiting_answer")) return "awaiting_answer"
  if (toolCalls.some((toolCall) => toolCall.status === "error")) return "error"
  if (toolCalls.some((toolCall) => toolCall.status === "cancelled")) return "cancelled"
  if (toolCalls.some((toolCall) => toolCall.status === "pending")) return "running"
  return "done"
}

function inferLoopStatusFromTurns(
  turns: TurnProjection[],
  messages: ChatMessage[],
): AgentLoopInfo["status"] {
  const messageStatus = inferLoopStatusFromMessages(messages)
  if (messageStatus === "awaiting_answer") return messageStatus
  const latestAgentNotification = [...turns]
    .reverse()
    .flatMap((turn) => turn.blocks)
    .find((block) => {
      if (block.type !== "system_notification" || !isRecord(block.content)) return false
      return (
        block.content.notification_type === "agent:start" ||
        block.content.notification_type === "agent:end"
      )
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

function toSelectionMap(value: unknown): Record<number, number[]> {
  if (!isRecord(value)) return {}
  const entries = Object.entries(value)
    .map(([questionKey, optionIndexes]) => {
      if (!Array.isArray(optionIndexes)) return null
      const parsedIndexes = optionIndexes
        .map((item) => (typeof item === "number" ? item : Number(item)))
        .filter((item) => Number.isInteger(item))
      return [Number(questionKey), parsedIndexes] as const
    })
    .filter((entry): entry is readonly [number, number[]] => entry !== null)
  return Object.fromEntries(entries) as Record<number, number[]>
}

function toCustomMap(value: unknown): Record<number, string> {
  if (!isRecord(value)) return {}
  const entries = Object.entries(value)
    .filter(([, text]) => typeof text === "string")
    .map(([questionKey, text]) => [Number(questionKey), text] as const)
  return Object.fromEntries(entries) as Record<number, string>
}

function extractAskAnswers(turns: TurnProjection[]): Record<string, AskUserAnswerData> {
  const answers: Record<string, AskUserAnswerData> = {}
  for (const turn of turns) {
    for (const block of turn.blocks) {
      if (block.type !== "ask_user_answer" || typeof block.tool_call_id !== "string") continue
      if (!isRecord(block.content)) continue
      const note = typeof block.content.note === "string" ? block.content.note.trim() : ""
      answers[block.tool_call_id] = {
        selections: toSelectionMap(block.content.selections),
        custom: toCustomMap(block.content.custom),
        ...(note ? { note } : {}),
      }
    }
  }
  return answers
}

export function parentForkToolCallIdFromTurn(turn: TurnProjection): string | null {
  if (
    typeof turn.parent_fork_tool_call_id === "string" &&
    turn.parent_fork_tool_call_id.length > 0
  ) {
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

export function messageContentFromTurn(turn: Pick<TurnProjection, "blocks">): MessageContent {
  const contents = turn.blocks.filter((block) => block.type === "text")
    .map((block) => normalizeMessageContent(block.content))
  if (contents.length === 0) return ""
  if (contents.length === 1) return contents[0]
  if (contents.every((content) => typeof content === "string")) return contents.join("")
  return contents.flatMap((content) => typeof content === "string"
    ? [{ type: "text" as const, text: content }] : content)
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

export function extractModeFromBlocks(blocks: ContentBlock[]): "planning" | "executing" | null {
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

  if (turn.blocks.some((block) => block.type === "plan_update")) {
    return {
      role: "tool",
      content: "",
      kind: "plan_update",
      blocks: turn.blocks,
      loop_name: turn.loop_id,
      entry_id: turn.turn_id,
      status: turn.status,
    }
  }

  const planningBlock = turn.blocks.find(
    (block) => block.type === "mode_change" || block.type === "plan_status",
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
        typeof planningBlock.content === "string"
          ? planningBlock.content
          : JSON.stringify(planningBlock.content ?? {}),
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

  const content = messageContentFromTurn(turn) || workspaceNotificationContent(turn)
  const reasoning = buildReasoning(turn)
  const toolCalls: ToolCallInfo[] | undefined =
    turn.tool_calls.length > 0
      ? turn.tool_calls.map((toolCall) => ({
          id: toolCall.id,
          name: toolCall.tool_name,
          display_name: toolCall.display_name,
          arguments: toolCall.arguments,
          result: toolCall.result ?? undefined,
          recorded_result: toolCall.recorded_result,
        ...(toolCall.evidence ? { evidence: toolCall.evidence } : {}),
          pending_question_ref: toolCall.pending_question_ref ?? undefined,
          workflow_steps: toolCall.workflow_steps ?? undefined,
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

  if (turn.role === "system" && !content && !toolCalls?.length && !completionNotice(turn.blocks)) {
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
    ...(turn.client_request_id ? { client_request_id: turn.client_request_id } : {}),
    ...(turn.chat_run ? { chat_run: turn.chat_run } : {}),
    status: turn.status,
    ...(typeof turn.duration_ms === "number" ? { duration_ms: turn.duration_ms } : {}),
    ...(turn.started_at ? { timestamp: turn.started_at } : {}),
    ...(turn.memory_refs?.length ? { memory_refs: turn.memory_refs } : {}),
    ...(turn.refs?.length ? { refs: turn.refs } : {}),
    ...(turn.context_attachments?.length ? { context_attachments: turn.context_attachments } : {}),
    ...(turn.topic_asset_refs?.length ? { topic_asset_refs: turn.topic_asset_refs } : {}),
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

function workflowLoopNotificationDescription(loopTurns: TurnProjection[]): string | null {
  for (const turn of loopTurns) {
    for (const block of turn.blocks) {
      if (block.type !== "system_notification" || !isRecord(block.content)) continue
      if (block.content.notification_type !== "agent:start") continue
      const metadata = block.content.metadata
      const fromMetadata =
        isRecord(metadata) && typeof metadata.description === "string" ? metadata.description : ""
      const direct = typeof block.content.description === "string" ? block.content.description : ""
      const description = (fromMetadata || direct).trim()
      if (description) return description
    }
  }
  return null
}

const WORKFLOW_STEP_FALLBACK_DESCRIPTION = "工作流步骤"

function rebuildAgentLoops(
  turns: TurnProjection[],
  messages: ChatMessage[],
  workflowRuns: Record<string, WorkflowRunState>,
): Record<string, AgentLoopInfo> {
  const childLoopNames = [
    ...new Set(turns.map((turn) => turn.loop_id).filter((name) => name !== "root")),
  ]
  if (childLoopNames.length === 0) return {}

  const rootToolCalls = messages
    .filter((message) => message.role === "assistant" && (message.loop_name ?? "root") === "root")
    .flatMap((message) => message.tool_calls ?? [])
  const agentToolCalls = rootToolCalls.filter((toolCall) => normalizedToolName(toolCall.name) === "Agent")
  const workflowRunToolCallIds = new Set(
    rootToolCalls.filter((toolCall) => isWorkflowRunToolName(toolCall.name)).map((toolCall) => toolCall.id),
  )
  const workflowLoopCounts = new Map<string, number>()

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
      const index = workflowLoopCounts.get(parentToolCallId) ?? 0
      workflowLoopCounts.set(parentToolCallId, index + 1)
      loops[loopName] = {
        toolCallId: loopName,
        description:
          workflowLoopNotificationDescription(loopTurns) ??
          workflowAgentStepDescription(workflowRuns[parentToolCallId], index) ??
          WORKFLOW_STEP_FALLBACK_DESCRIPTION,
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
            (toolCall) =>
              !usedToolCallIds.has(toolCall.id) && !explicitParentToolCallIds.has(toolCall.id),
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

function materialize(turns: TurnProjection[], workflowRuns: Record<string, WorkflowRunState>) {
  const projectedMessages = turns
    .map(cachedProjectionToMessage)
    .filter((message): message is ChatMessage => message !== null)
  const messages = projectedMessages.filter((message, index, allMessages) => {
    if (!message.blocks?.some((block) => block.type === "ask_user_answer")) return true
    const next = allMessages[index + 1]
    return !(next?.role === "user" && next.content === message.content)
  })
  const activeCompaction = [...turns]
    .reverse()
    .find(
      (turn): turn is TurnProjection =>
        turn.kind === "compaction" &&
        turn.status === "streaming" &&
        typeof turn.compaction_id === "string",
    )
  return {
    messages,
    agentLoops: rebuildAgentLoops(turns, projectedMessages, workflowRuns),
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

export function reconcileOptimisticUserTurns(
  currentTurns: TurnProjection[],
  incomingTurns: TurnProjection[],
): TurnProjection[] {
  return reconcileUserTurns(currentTurns, incomingTurns, true, false)
}

/** Reconcile a bulk authoritative window only by an echoed request identity.
 * Positional fallback is reserved for a single live turn from an older server. */
export function reconcileHistoricalUserTurns(
  currentTurns: TurnProjection[],
  incomingTurns: TurnProjection[],
): TurnProjection[] {
  return reconcileUserTurns(currentTurns, incomingTurns, false, true)
}

function reconcileUserTurns(
  currentTurns: TurnProjection[],
  incomingTurns: TurnProjection[],
  allowLiveFallback: boolean,
  keepUnclaimedOptimistic: boolean,
): TurnProjection[] {
  const preservedTurns = preserveClientRenderIds(currentTurns, incomingTurns)
  const optimisticUserTurns = currentTurns.filter(isOptimisticUserTurn)
  const optimisticByRequestId = new Map(
    optimisticUserTurns.map((turn) => [
      turn.turn_id.slice("local-user-".length),
      turn,
    ]),
  )
  const currentTurnIds = new Set(currentTurns.map((turn) => turn.turn_id))
  const claimedOptimisticIds = new Set<string>()
  const reconciled = preservedTurns.map((turn) => {
    const exactOptimistic =
      typeof turn.client_request_id === "string"
        ? optimisticByRequestId.get(turn.client_request_id)
        : undefined
    if (
      exactOptimistic &&
      !turn.turn_id.startsWith("local-user-") &&
      !claimedOptimisticIds.has(exactOptimistic.turn_id) &&
      isUserConfirmation(turn)
    ) {
      claimedOptimisticIds.add(exactOptimistic.turn_id)
      return { ...turn, client_render_id: exactOptimistic.turn_id }
    }
    const fallbackOptimistic = optimisticUserTurns.find(
      (candidate) => !claimedOptimisticIds.has(candidate.turn_id),
    )
    if (
      allowLiveFallback &&
      typeof turn.client_request_id !== "string" &&
      fallbackOptimistic &&
      isUserConfirmation(turn) &&
      !turn.turn_id.startsWith("local-user-") &&
      !currentTurnIds.has(turn.turn_id)
    ) {
      claimedOptimisticIds.add(fallbackOptimistic.turn_id)
      return { ...turn, client_render_id: fallbackOptimistic.turn_id }
    }
    return turn
  })
  const result =
    claimedOptimisticIds.size === 0
      ? reconciled
      : reconciled.filter((turn) => !claimedOptimisticIds.has(turn.turn_id))
  if (!keepUnclaimedOptimistic) return result
  // 只补回真正从结果里缺席的乐观 turn——claimedOptimisticIds 只覆盖"这次调用
  // 里用 client_request_id/位置兜底重新认领过"的情况，reconcile 一个已经
  // 包含这条乐观 turn 本身的列表（比如 upsertTurn 认领替换完之后，
  // withTurns 内部拿最终列表对自己再 reconcile 一遍）时，它既没被这次调用
  // 认领、也已经原样出现在 result 里，不能再重复拼一份。
  const resultIds = new Set(result.map((turn) => turn.turn_id))
  const unclaimedOptimisticTurns = optimisticUserTurns.filter(
    (turn) => !claimedOptimisticIds.has(turn.turn_id) && !resultIds.has(turn.turn_id),
  )
  return unclaimedOptimisticTurns.length === 0
    ? result
    : orderTurns([...result, ...unclaimedOptimisticTurns])
}

function isOptimisticUserTurn(turn: TurnProjection): boolean {
  return turn.role === "user" &&
    (turn.kind ?? "message") === "message" &&
    turn.turn_id.startsWith("local-user-")
}

function isUserConfirmation(turn: TurnProjection): boolean {
  return (
    (turn.role === "user" && (turn.kind ?? "message") === "message") ||
    turn.blocks.some((block) => block.type === "ask_user_answer")
  )
}

/**
 * 同一条回合换成新版本时保留本地已知、新版本却缺失的字段：
 * - client_render_id：乐观发言确认后的稳定渲染标识；
 * - memory_refs：完成投影与历史同步有时不带经验引用（引用只在流式过程中下发一次）。
 */
export function preserveLocalTurnMetadata(
  next: TurnProjection,
  previous: TurnProjection | undefined,
): TurnProjection {
  if (!previous) return next
  if (
    previous.kind === "compaction" &&
    previous.status !== "streaming" &&
    next.kind === "compaction" &&
    next.status === "streaming"
  ) {
    return { ...previous, sequence: next.sequence }
  }
  const memoryRefs = next.memory_refs?.length ? next.memory_refs : previous.memory_refs
  const clientRenderId = next.client_render_id || previous.client_render_id
  if (memoryRefs === next.memory_refs && clientRenderId === next.client_render_id) return next
  return {
    ...next,
    ...(memoryRefs?.length ? { memory_refs: memoryRefs } : {}),
    ...(clientRenderId ? { client_render_id: clientRenderId } : {}),
  }
}

function preserveClientRenderIds(
  currentTurns: TurnProjection[],
  incomingTurns: TurnProjection[],
): TurnProjection[] {
  const currentById = new Map(currentTurns.map((turn) => [turn.turn_id, turn]))
  return incomingTurns.map((turn) => preserveLocalTurnMetadata(turn, currentById.get(turn.turn_id)))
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

/**
 * 用一份新的 turn 列表重建会话状态。
 * addErrorMessage 注入的 role==="error" 消息不在 turns 里，默认会被物化过程抹掉；
 * 这里沿用锚点策略：只保留锚定在"当前最后一个 turn"上的错误气泡，
 * turn 推进（新消息 / rewind / 重连）时旧错误自动消失。
 */
export function withTurns(state: SessionState, turns: TurnProjection[]): SessionState {
  const orderedTurns = orderTurns(reconcileHistoricalUserTurns(state.turns, turns))
  const workflowRuns = rebuildWorkflowRuns(orderedTurns, state.workflowRuns)
  const { messages, agentLoops, activeCompaction } = materialize(orderedTurns, workflowRuns)
  const isWaitingForInput = orderedTurns.some((turn) =>
    turn.tool_calls.some((toolCall) => toolCall.status === "awaiting_answer"),
  )
  const stableAgentLoops = areAgentLoopsEqual(state.agentLoops, agentLoops)
    ? state.agentLoops
    : agentLoops
  const lastTurnId = orderedTurns[orderedTurns.length - 1]?.turn_id ?? null
  const preservedErrors = lastTurnId
    ? state.messages.filter(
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
    latestTurn?.status === "failed" && latestTurn.error_message
      ? userFacingErrorText(latestTurn.error_message)
      : null
  const bubbleError =
    historyError ?? (latestTurn && hasTurnSandboxOom(latestTurn) ? OOM_MESSAGE : null)
  const errorMessages = bubbleError
    ? preservedErrors.some((message) => message.content === bubbleError)
      ? preservedErrors
      : [{ role: "error" as const, content: bubbleError, loop_name: "root", entry_id: `${ERROR_ANCHOR_PREFIX}${lastTurnId}:0` }]
    : preservedErrors
  const mergedMessages = [...messagesWithRenderIds, ...errorMessages]
  const latestMode = [...orderedTurns]
    .reverse()
    .map((turn) => extractModeFromBlocks(turn.blocks))
    .find((mode): mode is "planning" | "executing" => mode !== null)
  const askAnswersFromHistory = extractAskAnswers(orderedTurns)
  const presentToolCallIds = new Set(
    orderedTurns.flatMap((turn) => turn.tool_calls.map((toolCall) => toolCall.id)),
  )
  const askAnswers: Record<string, AskUserAnswerData> = { ...askAnswersFromHistory }
  for (const [toolCallId, answer] of Object.entries(state.askAnswers)) {
    if (!(toolCallId in askAnswers) && presentToolCallIds.has(toolCallId)) {
      askAnswers[toolCallId] = answer
    }
  }
  return {
    ...state,
    turns: orderedTurns,
    messages: mergedMessages,
    errorMessage: historyError ?? (
      lastTurnId === (state.turns[state.turns.length - 1]?.turn_id ?? null)
        ? state.errorMessage
        : null
    ),
    agentLoops: stableAgentLoops,
    workflowRuns: sameWorkflowRuns(state.workflowRuns, workflowRuns) ? state.workflowRuns : workflowRuns,
    activeCompaction,
    askAnswers,
    mode: latestMode ?? state.mode,
    status: isWaitingForInput ? "waiting_for_input" : state.status,
    isStreaming: !isWaitingForInput && state.isStreaming,
  }
}

/**
 * 安装一份服务端权威队列快照。旧 revision、别的会话或结构不合法的快照一律不采纳，
 * 直接返回原 state——引用不变，订阅者不会收到多余通知。
 */
export function withQueue(state: SessionState, snapshot: SessionQueueSnapshot): SessionState {
  if (!shouldApplySnapshot(state.queue, snapshot)) return state
  return { ...state, queue: snapshot }
}

let localTurnCounter = 0

export function addUserMessage(
  state: SessionState,
  content: MessageContent,
  clientRequestId?: string,
  topicAssetRefs?: TopicAssetRef[],
  refs?: import("../schemas/plugin-refs").MessageRef[],
  contextAttachments?: import("../schemas/context-attachments").ContextAttachment[],
): SessionState {
  localTurnCounter += 1
  const turnId = `local-user-${clientRequestId ?? `${Date.now()}-${localTurnCounter}`}`
  const optimisticTurn: TurnProjection = {
    id: turnId,
    sequence: Math.max(0, ...state.turns.map((turn) => turn.sequence)) + 1,
    turn_id: turnId,
    client_render_id: turnId,
    ...(clientRequestId ? { client_request_id: clientRequestId } : {}),
    ...(refs ? { refs } : {}),
    ...(contextAttachments?.length ? { context_attachments: contextAttachments } : {}),
    ...(topicAssetRefs?.length ? { topic_asset_refs: topicAssetRefs } : {}),
    loop_id: "root",
    role: "user",
    status: "streaming",
    blocks: [{ type: "text", content }],
    tool_calls: [],
    model: null,
    usage: null,
    duration_ms: 0,
  }
  return withTurns(state, [...state.turns, optimisticTurn])
}

export function upsertTurn(state: SessionState, turn: TurnProjection): SessionState {
  let existing = [...state.turns]
  const [nextTurn] = reconcileOptimisticUserTurns(existing, [turn])
  const claimedOptimisticId = nextTurn.client_render_id
  if (claimedOptimisticId?.startsWith("local-user-")) {
    existing = existing.filter((item) => item.turn_id !== claimedOptimisticId)
  }
  const index = existing.findIndex((item) => item.turn_id === nextTurn.turn_id)
  if (index >= 0) {
    existing[index] = preserveLocalTurnMetadata(nextTurn, existing[index])
  } else {
    existing.push(nextTurn)
  }
  return withTurns({ ...state, turns: existing }, existing)
}

/** Commit projection-only updates in arrival order, then materialize the sorted timeline. */
export function upsertTurns(state: SessionState, updates: readonly TurnProjection[]): SessionState {
  if (!updates.length) return state
  const byId = new Map(state.turns.map((turn) => [turn.turn_id, turn]))
  const optimistic = state.turns.filter(isOptimisticUserTurn)
  let nextUnclaimed = 0

  for (const update of updates) {
    const previous = byId.get(update.turn_id)
    let turn = preserveLocalTurnMetadata(update, previous)
    if (isUserConfirmation(turn) && !turn.turn_id.startsWith("local-user-")) {
      if (typeof turn.client_request_id === "string") {
        const exact = byId.get(`local-user-${turn.client_request_id}`)
        if (exact && isOptimisticUserTurn(exact)) turn = { ...turn, client_render_id: exact.turn_id }
      } else if (!previous) {
        // Legacy live confirmations claim the first remaining optimistic turn in timeline order.
        while (nextUnclaimed < optimistic.length && !byId.has(optimistic[nextUnclaimed].turn_id)) {
          nextUnclaimed += 1
        }
        const fallback = optimistic[nextUnclaimed]
        if (fallback) turn = { ...turn, client_render_id: fallback.turn_id }
      }
    }
    if (turn.client_render_id?.startsWith("local-user-")) byId.delete(turn.client_render_id)
    byId.set(turn.turn_id, turn)
  }

  const turns = [...byId.values()]
  return withTurns({ ...state, turns }, turns)
}

export function addErrorMessage(state: SessionState, content: string): SessionState {
  const anchorTurnId = state.turns[state.turns.length - 1]?.turn_id ?? null
  const entry_id = anchorTurnId
    ? `${ERROR_ANCHOR_PREFIX}${anchorTurnId}:0`
    : undefined
  if (state.messages.some((message) =>
    message.role === "error" && message.entry_id === entry_id && message.content === content
  )) return state
  const others = entry_id
    ? state.messages.filter((message) => !(message.role === "error" && message.entry_id === entry_id))
    : state.messages
  return {
    ...state,
    messages: [...others, { role: "error", content, loop_name: "root", entry_id }],
  }
}

export function markInterrupted(state: SessionState): SessionState {
  return markStreamingTurns(state, "interrupted", "cancelled")
}

export function markFailed(state: SessionState): SessionState {
  return markStreamingTurns(state, "failed", "error")
}

function markStreamingTurns(
  state: SessionState,
  turnStatus: "interrupted" | "failed",
  toolCallStatus: "cancelled" | "error",
): SessionState {
  const turns = state.turns.map((turn) => {
    if (turn.status !== "streaming") return turn
    return {
      ...turn,
      status: turnStatus,
      tool_calls: turn.tool_calls.map((toolCall) =>
        toolCall.status === "pending" || toolCall.status === "awaiting_answer"
          ? { ...toolCall, status: toolCallStatus }
          : toolCall,
      ),
    }
  })
  return withTurns(state, turns)
}

function sameWorkflowRuns(
  left: Record<string, WorkflowRunState>,
  right: Record<string, WorkflowRunState>,
): boolean {
  const leftKeys = Object.keys(left)
  if (leftKeys.length !== Object.keys(right).length) return false
  return leftKeys.every((key) => left[key] === right[key])
}

/**
 * 叠加一条实时 workflow 事件。工具调用已经结束（时间线以工具结果为准）或不在当前 turn 列表里时
 * 忽略；工作流名固定取工具参数，与历史同源。
 */
export function withWorkflowEvent(
  state: SessionState,
  toolCallId: string,
  type: string,
  payload: Record<string, unknown>,
): SessionState {
  const toolCall = state.turns.flatMap((turn) => turn.tool_calls).find((call) => call.id === toolCallId)
  if (!toolCall || !isWorkflowRunToolName(toolCall.tool_name)) return state
  if (toolCall.status === "done" || toolCall.status === "error" || toolCall.status === "cancelled") {
    return state
  }
  const next = applyWorkflowEvent(state.workflowRuns[toolCallId], toolCallId, type, payload)
  if (!next) return state
  const run = { ...next, name: workflowNameFromArguments(toolCall.arguments) }
  const workflowRuns = { ...state.workflowRuns, [toolCallId]: run }
  const { agentLoops } = materialize(state.turns, workflowRuns)
  return {
    ...state,
    workflowRuns,
    agentLoops: areAgentLoopsEqual(state.agentLoops, agentLoops) ? state.agentLoops : agentLoops,
  }
}

/**
 * 撤回还没被服务端确认的乐观发言：`clientRequestIds` 给出时只撤回这些请求，否则撤回全部。
 * 用于排队中断的 chat:end（服务端取消了排队中的发送）。
 */
export function withoutOptimisticUserTurns(
  state: SessionState,
  clientRequestIds?: readonly string[],
): SessionState {
  const cancelled = clientRequestIds?.length
    ? new Set(clientRequestIds.map((requestId) => `local-user-${requestId}`))
    : null
  const retained = state.turns.filter(
    (turn) =>
      turn.role !== "user" ||
      !turn.turn_id.startsWith("local-user-") ||
      (cancelled !== null && !cancelled.has(turn.turn_id)),
  )
  if (retained.length === state.turns.length) return state
  return withTurns({ ...state, turns: retained }, retained)
}
