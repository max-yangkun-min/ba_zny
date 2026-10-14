import { normalizeContextAttachments } from "../../schemas/context-attachments"
import { normalizeMessageRefs } from "../../schemas/plugin-refs"
import { normalizeTopicAssetRefs } from "../../schemas/topic-assets"
import type { MemoryRef, RunTiming, TurnProjection } from "../../schemas/projection"
import {
  attachToolEvidence,
  applyAskUserPauseToTurn,
  applyChildPauseToParent,
  applyChildResultToParent,
  appendTextBlock,
  appendToolCallArguments,
  appendToolResultDelta,
  applyToolResult,
  buildCompactionTurn,
  buildMarkerTurn,
  buildSystemNotificationBlock,
  buildSystemNotificationTurn,
  type ChildPauseInfo,
  normalizeChildPause,
  normalizePostChatFollowup,
  restoreAnsweredAskUserJson,
  setToolCallStatus,
  sourceLoopFor,
  upsertToolCall,
} from "./helpers"
import { isRecord } from "../type-guards"
import { createTurnState, PAUSE_TOOL_NAMES, snapshot, toolStatusFromResult, type TurnState } from "./state"
import { buildContextTurn } from "./context"

// Keep aligned with host/projections/_notifications.py::background_task_status.
function backgroundTaskStatus(payload: Record<string, unknown>): "done" | "error" {
  const tasks = Array.isArray(payload.tasks) ? payload.tasks : []
  return tasks.some((task) => isRecord(task) && (
    ["failed", "cancelled", "lost"].includes(String(task.status)) ||
    (typeof task.exit_code === "number" && task.exit_code !== 0)
  )) ? "error" : "done"
}

export interface RawEvent {
  log_seq?: number
  step_log_seq?: number
  delta_seq?: number
  type: string
  payload: Record<string, unknown>
}

/** 在任何事件处理前确认 Socket.IO 批次已到达客户端。 */
export function acknowledgeTurnEvents(acknowledge?: () => void): void {
  acknowledge?.()
}

export type ProjectionUpdate =
  | { kind: "upsert"; turn: TurnProjection }
  | {
      kind: "workspace_changed"
      loopId: string
      toolCallId?: string
      toolName?: string
      workspacePath?: string
      /** 本次工具改动的文件（相对工作区）。缺省表示不知道具体文件，按整体变化处理。 */
      paths?: string[]
    }

/** 是否包含会改变聊天运行生命周期的事件。纯观测/整理事件不启动新一轮。 */
export function hasChatRunEvent(events: RawEvent[]): boolean {
  return events.some(
    (event) =>
      event.type !== "llm:first_token:delivered" &&
      event.type !== "session:post_chat_followup" &&
      event.type !== "loop:tool_bridge" &&
      !event.type.startsWith("compaction:"),
  )
}

/**
 * 缺失 chat:end 时的终态兜底。只有被投影接受到当前 assistant turn 的 followup
 * 才能结束流式态；陈旧 followup 或其后已有新轮事件时均返回 false。
 */
export function acceptedPostChatFollowupCompletesLatestRun(
  events: RawEvent[],
  updates: ProjectionUpdate[],
): boolean {
  const acceptedAssistantEntryIds = new Set(
    updates.flatMap((update) => {
      if (update.kind !== "upsert") return []
      const followup = update.turn.post_chat_followup
      return followup?.assistant_entry_id ? [followup.assistant_entry_id] : []
    }),
  )
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== "session:post_chat_followup") continue
    const assistantEntryId = String(event.payload.assistant_entry_id ?? "")
    return (
      acceptedAssistantEntryIds.has(assistantEntryId) &&
      !hasChatRunEvent(events.slice(index + 1))
    )
  }
  return false
}

type FollowupTurn = TurnProjection

function isConversationTurn(turn: TurnProjection): boolean {
  return (
    (turn.role === "user" || turn.role === "assistant") &&
    (turn.kind ?? "message") === "message" &&
    !turn.blocks.some(
      (block) =>
        block.type === "mode_change" ||
        block.type === "plan_status" ||
        block.type === "ask_user_answer",
    )
  )
}

function completedResponseText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return content == null ? "" : String(content)
  return content
    .filter(
      (part): part is Record<string, unknown> =>
        typeof part === "object" && part !== null && !Array.isArray(part),
    )
    .filter((part) => part.type === "text")
    .map((part) => String(part.text ?? ""))
    .join("")
}

function replaceTextContent(state: TurnState, content: string): void {
  const currentContent = state.blocks
    .filter((block) => block.type === "text")
    .map((block) => String(block.content ?? ""))
    .join("")
  if (currentContent === content) return
  const replacement = { type: "text" as const, content }
  const blocks: TurnState["blocks"] = []
  let inserted = false
  for (const block of state.blocks) {
    if (block.type === "text") {
      if (content && !inserted) {
        blocks.push(replacement)
        inserted = true
      }
      continue
    }
    blocks.push(block)
  }
  if (content && !inserted) {
    const toolIndex = blocks.findIndex((block) => block.type === "tool_use")
    blocks.splice(toolIndex < 0 ? blocks.length : toolIndex, 0, replacement)
  }
  state.blocks = blocks
}

function applyResponseBlockOrder(state: TurnState, value: unknown): boolean {
  // Keep this decision path aligned with ProjectionBuilder._apply_response_block_order.
  if (!Array.isArray(value)) return false
  const ordered: TurnState["blocks"] = []
  for (const item of value) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue
    const block = item as Record<string, unknown>
    if (block.type === "text" || block.type === "thinking") {
      const content = String(block[block.type] ?? "")
      if (content) ordered.push({ type: block.type, content })
      continue
    }
    if (block.type !== "tool_call") continue
    const toolCallId = String(block.id ?? "")
    const toolBlock = state.blocks.find(
      (candidate) =>
        candidate.type === "tool_use" && candidate.tool_call_id === toolCallId,
    )
    if (toolBlock) ordered.push(toolBlock)
  }
  if (ordered.length === 0 && value.length > 0) return false
  const unrelatedBlocks = state.blocks.filter(
    (block) =>
      block.type !== "text" && block.type !== "thinking" && block.type !== "tool_use",
  )
  state.blocks = [...ordered, ...unrelatedBlocks]
  return true
}

export class ClientProjectionBuilder {
  private activeTurns = new Map<string, TurnState>()
  private lastTurnIds = new Map<string, string>()
  private latestTurns = new Map<string, TurnProjection>()
  private turnsById = new Map<string, TurnProjection>()
  private loopDescriptions = new Map<string, string>()
  /** loop_name → 正在运行的子智能体起点，agent:end 结算并挂到父工具调用上。 */
  private activeSubagentRuns = new Map<string, { runId: string; startedAt: string }>()
  private pendingChildPauses = new Map<string, ChildPauseInfo>()
  /** 作答后子回路续跑，最终回复就是随后落盘的父 Agent 工具结果。 */
  private answeredChildParents = new Map<string, { parentLoopName: string; parentToolCallId: string }>()
  private pendingMemoryRefs = new Map<string, { turnId: string; refs: MemoryRef[] }>()
  private activeCompactions = new Map<string, Record<string, unknown>>()
  private failedCompactions = new Map<string, Record<string, unknown>>()
  private seq = 0
  private syntheticCounter = 0
  private displayNameResolver: (name: string) => string

  constructor(displayNameResolver?: (name: string) => string) {
    this.displayNameResolver = displayNameResolver ?? ((n) => n)
  }

  processBatch(events: RawEvent[]): ProjectionUpdate[] {
    const lastUpsertByTurn = new Map<string, ProjectionUpdate & { kind: "upsert" }>()
    const nonUpserts: ProjectionUpdate[] = []
    for (const event of events) {
      const updates = this.processEvent(event)
      if (!updates) continue
      for (const u of updates) {
        if (u.kind === "upsert") {
          lastUpsertByTurn.set(u.turn.turn_id, u)
        } else {
          nonUpserts.push(u)
        }
      }
    }
    return [...nonUpserts, ...lastUpsertByTurn.values()]
  }

  processEvent(event: RawEvent): ProjectionUpdate[] | null {
    const payload = event.payload
    const loopId = String(payload.loop_name ?? "root")

    switch (event.type) {
      case "memory:inject:done":
        return this.onMemoryInject(loopId, payload)
      case "memory:inject:none":
        return null
      case "context:entry":
        return this.onContextEntry(payload)
      case "loop:turn":
        return this.onLoopTurn(loopId, payload)
      case "mode:change":
        return this.onModeChange(loopId, payload)
      case "plan:status:update":
        return this.onPlanStatusUpdate(loopId, payload)
      case "workspace:changed":
        return this.onWorkspaceChanged(loopId, payload)
      case "agent:start":
        return this.onAgentStart(loopId, payload)
      case "bg:started":
        return this.onBgStarted(loopId, payload)
      case "bg:tasks_completed":
        return this.onBgTasksCompleted(loopId, payload)
      case "loop:ask_user_answer":
        return this.onAskUserAnswer(loopId, payload)
      case "user:message":
        return this.onUserMessage(loopId, payload)
      case "session:post_chat_followup":
        return this.onPostChatFollowup(payload)
    }

    if (event.type.startsWith("compaction:"))
      return this.onCompaction(event.type, loopId, payload)

    if (event.type === "llm:first_token:delivered") {
      const targetTurnId = String(payload.turn_id ?? "")
      const active = this.activeTurns.get(loopId)
      if (active && (!targetTurnId || active.turnId === targetTurnId)) {
        this.applyFirstTokenDelivery(active, payload)
        return this.syncPatch(active)
      }
      const latest = targetTurnId
        ? this.turnsById.get(targetTurnId)
        : this.latestTurns.get(loopId)
      const duration = payload.first_token_delivery_ms
      if (!latest || latest.role !== "assistant" || typeof duration !== "number" || duration < 0) {
        return null
      }
      const turn = { ...latest, first_token_delivery_ms: duration }
      this.turnsById.set(turn.turn_id, turn)
      if (this.latestTurns.get(loopId)?.turn_id === turn.turn_id) {
        this.latestTurns.set(loopId, turn)
      }
      return [{ kind: "upsert", turn }]
    }

    const state = this.activeTurns.get(loopId)
    if (!state) {
      if (event.type === "chat:end") {
        this.pendingMemoryRefs.delete(loopId)
        return null
      }
      if (event.type === "agent:end") return this.onAgentEnd(null, loopId, payload)
      return null
    }

    switch (event.type) {
      case "llm:stream:reset":
        state.blocks = []
        state.toolCalls = []
        state.usage = null
        state.responseDone = false
        state.firstTokenMs = null
        state.streamDurationMs = null
        state.firstTokenDeliveryMs = null
        return this.syncPatch(state)
      case "llm:thinking:delta":
        this.applyFirstTokenDelivery(state, payload)
        return this.onDelta(state, "thinking", "", String(payload.content ?? ""))
      case "llm:content:delta":
        this.applyFirstTokenDelivery(state, payload)
        return this.onDelta(state, "text", "", String(payload.content ?? ""))
      case "llm:content:complete":
        replaceTextContent(state, String(payload.content ?? ""))
        return this.syncPatch(state)
      case "llm:content:done":
        this.applyStreamTiming(state, payload)
        return this.syncPatch(state)
      case "llm:tool_call:created":
        this.applyFirstTokenDelivery(state, payload)
        return this.onToolCallCreated(state, payload)
      case "llm:tool_call:arguments:delta":
        this.applyFirstTokenDelivery(state, payload)
        return this.onToolCallArgumentsDelta(state, payload)
      case "llm:response:done":
        return this.onResponseDone(state, loopId, payload)
      case "tool:result:delta":
        return this.onToolResultDelta(state, payload)
      case "tool:result:done":
        return this.onToolResultDone(state, loopId, payload)
      case "loop:tool_ui":
        return this.onToolUi(state, payload)
      case "loop:tool_bridge":
        return this.onToolBridge(state, payload)
      case "tool:approval:required":
        return this.onToolApprovalRequired(state, payload)
      case "loop:child_pause":
        return this.onChildPause(state, loopId, payload)
      case "chat:end":
        return this.onChatEnd(state, loopId, payload)
      case "agent:end":
        return this.onAgentEnd(state, loopId, payload)
      default:
        return null
    }
  }

  reset(): void {
    this.activeTurns.clear()
    this.lastTurnIds.clear()
    this.latestTurns.clear()
    this.turnsById.clear()
    this.loopDescriptions.clear()
    this.activeSubagentRuns.clear()
    this.pendingChildPauses.clear()
    this.answeredChildParents.clear()
    this.pendingMemoryRefs.clear()
    this.activeCompactions.clear()
    this.failedCompactions.clear()
    this.seq = 0
    this.syntheticCounter = 0
  }

  /** A durable snapshot supersedes only this turn's temporary overlay. */
  acceptDurableTurn(turn: TurnProjection): void {
    this.seedSequence(turn.sequence)
    if (!isConversationTurn(turn)) return
    const active = this.activeTurns.get(turn.loop_id)
    if (active?.turnId === turn.turn_id) this.activeTurns.delete(turn.loop_id)
    this.turnsById.set(turn.turn_id, turn)
    const latest = this.latestTurns.get(turn.loop_id)
    // A late annotation for an older turn must not displace a newer live turn.
    if ((!active || active.turnId === turn.turn_id) &&
        (!latest || latest.turn_id === turn.turn_id || turn.sequence >= latest.sequence)) {
      this.latestTurns.set(turn.loop_id, turn)
      this.lastTurnIds.set(turn.loop_id, turn.turn_id)
    }
  }

  seedSequence(maxSeq: number): void {
    if (maxSeq > this.seq) {
      this.seq = maxSeq
    }
  }

  _seedTurns(turns: TurnProjection[]): void {
    const latestTurns = new Map<string, TurnProjection>()
    const turnsById = new Map<string, TurnProjection>()
    for (const turn of turns) {
      this.seedSequence(turn.sequence)
      if (!isConversationTurn(turn)) continue
      turnsById.set(turn.turn_id, turn)
      const current = latestTurns.get(turn.loop_id)
      if (!current || turn.sequence >= current.sequence) {
        latestTurns.set(turn.loop_id, turn)
      }
    }
    this.latestTurns = latestTurns
    this.turnsById = turnsById
  }

  // --- Event handlers ---

  private onMemoryInject(
    loopId: string,
    payload: Record<string, unknown>,
  ): null {
    const refs = payload.memory_refs
    const turnId = String(payload.turn_id ?? "")
    if (Array.isArray(refs) && refs.length > 0) {
      this.pendingMemoryRefs.set(loopId, {
        turnId,
        refs: refs.map((r: Record<string, unknown>) => ({
          id: Number(r.id),
          content_preview: String(r.content_preview ?? ""),
          skill_name: r.skill_name != null ? String(r.skill_name) : null,
        })),
      })
    }
    return null
  }

  private onContextEntry(
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] | null {
    if (!isRecord(payload.entry)) return null
    const turn = buildContextTurn(payload.entry, this.nextSeq())
    return turn ? [{ kind: "upsert", turn }] : null
  }

  private onLoopTurn(
    loopId: string,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] {
    let turnId = String(payload.turn_id ?? this.nextTurnId(`turn:${loopId}`))
    let memoryRefs: MemoryRef[] | null = null

    // 记忆锚点只认它自己那一轮（和后端 `ProjectionBuilder._consume_memory_inject`
    // 同一套规则）：memory:inject:done 带的 turn_id 就是本次 chat 首个模型回合的 id。
    // 无条件让「下一个 loop:turn」领走的话，首个模型回合之前插入的 turn（例如
    // 其他先行工具回合）会被改写成同一个 id，随后真正的
    // 首轮回合按 id 替换，检索卡片就被回答覆盖了。老事件里 turn_id 可能为空，那时
    // 保留「下一个回合领走」的旧行为。
    const pending = this.pendingMemoryRefs.get(loopId)
    if (pending && (!pending.turnId || pending.turnId === turnId)) {
      this.pendingMemoryRefs.delete(loopId)
      if (pending.turnId) turnId = pending.turnId
      memoryRefs = pending.refs
    }

    const rawCw = payload.context_window
    const contextWindow =
      typeof rawCw === "number" && rawCw > 0 ? Math.trunc(rawCw) : 0

    const state = createTurnState(turnId, loopId, {
      model: optStr(payload.model),
      contextWindow,
      memoryRefs,
    })

    this.activeTurns.set(loopId, state)
    this.lastTurnIds.set(loopId, turnId)

    const turn = snapshot(state, this.nextSeq(), "streaming")
    this.latestTurns.set(loopId, turn)
    this.turnsById.set(turn.turn_id, turn)
    return [{ kind: "upsert", turn }]
  }

  private onModeChange(
    loopId: string,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] {
    const content: Record<string, string> = {}
    if (payload.from != null && payload.from !== "") content.from = String(payload.from)
    if (payload.to != null && payload.to !== "") content.to = String(payload.to)
    const turn = buildMarkerTurn(
      this.nextSeq(),
      optStr(payload.entry_id) ?? this.nextTurnId("mode_change"),
      loopId,
      "mode_change",
      content,
    )
    return [{ kind: "upsert", turn }]
  }

  private onPlanStatusUpdate(
    loopId: string,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] {
    let statuses = payload.statuses
    if (typeof statuses !== "object" || statuses === null) {
      statuses = payload._statuses ?? {}
    }
    const turn = buildMarkerTurn(
      this.nextSeq(),
      this.nextTurnId("plan_status"),
      loopId,
      "plan_status",
      { plan_yaml: payload.plan_yaml ?? "", statuses },
    )
    return [{ kind: "upsert", turn }]
  }

  private onWorkspaceChanged(
    loopId: string,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] {
    const updates: ProjectionUpdate[] = [
      {
        kind: "workspace_changed",
        loopId,
        toolCallId: optStr(payload.tool_call_id) ?? undefined,
        toolName: toolNameFromPayload(payload) ?? undefined,
        workspacePath: isRecord(payload.workspace_change)
          ? optStr(payload.workspace_change.to) ?? undefined
          : undefined,
        ...changedPaths(payload.paths),
      },
    ]
    const change = payload.workspace_change
    if (isRecord(change)) {
      const source = optStr(change.source) ?? ""
      const projectName = optStr(change.project_name) ?? ""
      const fromPath = optStr(change.from) ?? ""
      const toPath = optStr(change.to) ?? ""
      const filesCopied =
        typeof change.files_copied === "number" ? change.files_copied : 0
      updates.unshift({
        kind: "upsert",
        turn: buildSystemNotificationTurn(
          this.nextSeq(),
          this.nextTurnId("workspace_change"),
          loopId,
          "workspace_change",
          "done",
          source === "cli:blade" && projectName
            ? `项目「${projectName}」已创建`
            : "工作目录已切换",
          source === "cli:blade" && projectName
            ? `${filesCopied > 0 ? `已复制 ${filesCopied} 项当前文件。` : "已原地使用当前文件夹。"} 后续工作将在 ${toPath} 进行。`
            : `工作目录已从 ${fromPath} 切换到 ${toPath}。后续工作将在新目录进行。`,
          { ...change },
        ),
      })
    }
    const state = this.activeTurns.get(loopId)
    if (state) {
      const turn = snapshot(state, this.nextSeq(), "streaming")
      this.latestTurns.set(loopId, turn)
      this.lastTurnIds.set(loopId, turn.turn_id)
      updates.push({ kind: "upsert", turn })
    }
    return updates
  }

  private onAgentStart(
    loopId: string,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] {
    const description = optStr(payload.description)
    if (description) this.loopDescriptions.set(loopId, description)
    const subagentStartedAt = optStr(payload.started_at)
    if (subagentStartedAt) {
      this.activeSubagentRuns.set(loopId, {
        runId: optStr(payload.run_id) ?? loopId,
        startedAt: subagentStartedAt,
      })
    }
    const turn = buildSystemNotificationTurn(
      this.nextSeq(),
      this.nextTurnId("agent:start"),
      loopId,
      "agent:start",
      "running",
      `Agent: ${payload.description ?? payload.skill_id ?? "agent"}`,
      optStr(payload.prompt),
      {
        skill_id: optStr(payload.skill_id),
        description: optStr(payload.description),
        parent_fork_tool_call_id: optStr(payload.parent_fork_tool_call_id),
      },
    )
    return [{ kind: "upsert", turn }]
  }

  private onBgStarted(
    loopId: string,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] {
    const taskId = optStr(payload.task_id) ?? ""
    const command = optStr(payload.command)
    const description = optStr(payload.description)
    const turn = buildSystemNotificationTurn(
      this.nextSeq(),
      this.nextTurnId("bg:started"),
      loopId,
      "bg:started",
      "running",
      description ?? `Background: ${taskId || "task"}`,
      command,
      { task_id: taskId, command, description },
    )
    return [{ kind: "upsert", turn }]
  }

  private onBgTasksCompleted(
    loopId: string,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] {
    const taskIds = Array.isArray(payload.task_ids) ? payload.task_ids : []
    const count = typeof payload.count === "number" ? payload.count : taskIds.length
    const detail = taskIds.map(String).join(", ")
    const turn = buildSystemNotificationTurn(
      this.nextSeq(),
      this.nextTurnId("bg:tasks_completed"),
      loopId,
      "bg:tasks_completed",
      backgroundTaskStatus(payload),
      `Background tasks completed (${count})`,
      detail || null,
      { task_ids: taskIds, count },
    )
    return [{ kind: "upsert", turn }]
  }

  private onAskUserAnswer(
    loopId: string,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] {
    const toolCallId = String(payload.tool_call_id ?? "")
    const pending = this.pendingChildPauses.get(toolCallId)
    const parent = pending ?? [...this.latestTurns.values()].flatMap((turn) =>
      turn.tool_calls
        .filter((call) => call.pending_question_ref?.child_tool_call_id === toolCallId)
        .map((call) => ({ parentLoopName: turn.loop_id, parentToolCallId: call.id })),
    )[0]
    if (parent) {
      this.answeredChildParents.set(loopId, {
        parentLoopName: parent.parentLoopName,
        parentToolCallId: parent.parentToolCallId,
      })
    }
    const parentLoopId = parent?.parentLoopName

    // clear child pause
    if (pending) {
      this.pendingChildPauses.delete(toolCallId)
      const childTurn =
        this.activeTurns.get(pending.childLoopName) ??
        this.latestTurns.get(pending.childLoopName)
      restoreAnsweredAskUserJson(childTurn, pending.childToolCallId)
      setToolCallStatus(childTurn, pending.childToolCallId, "done", null, null)
    }
    if (parent) {
      const parentTurn =
        this.activeTurns.get(parent.parentLoopName) ??
        this.latestTurns.get(parent.parentLoopName)
      setToolCallStatus(parentTurn, parent.parentToolCallId, "done", null, null)
    }

    // clear direct ask-user pause
    const directTurn = this.activeTurns.get(loopId) ?? this.latestTurns.get(loopId)
    restoreAnsweredAskUserJson(directTurn, toolCallId)
    setToolCallStatus(directTurn, toolCallId, "done", null, null)

    const updates = this.collectLoopUpdates(loopId, parentLoopId)
    const entryId = typeof payload.entry_id === "string" ? payload.entry_id : ""
    if (!entryId) return updates
    const answerData = isRecord(payload.answer_data) ? payload.answer_data : {}
    const answerTurn: TurnProjection = {
      id: entryId,
      sequence: this.nextSeq(),
      turn_id: entryId,
      loop_id: loopId,
      kind: "message",
      role: "assistant",
      status: "completed",
      blocks: [
        {
          type: "ask_user_answer",
          content: answerData,
          tool_call_id: toolCallId || null,
        },
      ],
      tool_calls: [],
      model: null,
      usage: null,
      duration_ms: 0,
      client_request_id:
        typeof payload.client_request_id === "string" ? payload.client_request_id : null,
    }
    return [...updates, { kind: "upsert", turn: answerTurn }]
  }

  private onUserMessage(
    _loopId: string,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] {
    const entryId = String(payload.entry_id ?? this.nextTurnId("user"))
    const displayContent = payload.display_content ?? payload.content ?? ""
    const refs = normalizeMessageRefs(payload.refs)
    const turn: TurnProjection = {
      id: entryId,
      sequence: this.nextSeq(),
      turn_id: entryId,
      loop_id: "root",
      kind: "message",
      role: "user",
      status: "completed",
      blocks: [{ type: "text", content: displayContent }],
      ...(refs.length ? { refs } : {}),
      context_attachments: normalizeContextAttachments(payload.context_attachments),
      topic_asset_refs: normalizeTopicAssetRefs(payload.topic_asset_refs),
      tool_calls: [],
      model: null,
      usage: null,
      duration_ms: 0,
      client_request_id:
        typeof payload.client_request_id === "string" ? payload.client_request_id : null,
    }
    if (payload.start_reason === "background-completion") {
      turn.blocks.push({ type: "system_notification", content: { notification_type: "bg:wakeup" } })
    }
    this.latestTurns.set("root", turn)
    return [{ kind: "upsert", turn }]
  }

  private onPostChatFollowup(
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] | null {
    const assistantEntryId = String(payload.assistant_entry_id ?? "")
    const latest = this.latestTurns.get("root") as FollowupTurn | undefined
    if (
      !latest ||
      latest.role !== "assistant" ||
      latest.turn_id !== assistantEntryId
    ) {
      return null
    }

    const postChatFollowup = normalizePostChatFollowup(payload, assistantEntryId)
    if (!postChatFollowup) return null
    const turn: FollowupTurn = {
      ...latest,
      post_chat_followup: postChatFollowup,
    }
    this.latestTurns.set("root", turn)
    return [{ kind: "upsert", turn }]
  }

  // --- Delta / streaming events ---

  private onDelta(
    state: TurnState,
    blockType: "thinking" | "text",
    _toolCallId: string,
    content: string,
  ): ProjectionUpdate[] | null {
    if (!content) return null
    appendTextBlock(state, blockType, content)
    return this.syncPatch(state)
  }

  private onToolCallCreated(
    state: TurnState,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] | null {
    // Compatibility with servers that used created for argument fragments.
    if ("arguments_delta" in payload) {
      return this.onToolCallArgumentsDelta(state, payload)
    }
    const toolCallId = String(payload.id ?? "")
    const toolName = toolNameFromPayload(payload)
    const displayName = String(payload.display_name ?? "") || this.displayNameResolver(toolName)
    const args = toolArgsFromPayload(payload)
    upsertToolCall(state, toolCallId, toolName, displayName, args)
    return this.syncPatch(state)
  }

  private onToolCallArgumentsDelta(
    state: TurnState,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] | null {
    const delta = String(payload.arguments_delta ?? "")
    const toolCallId = String(payload.id ?? "")
    if (!delta || !toolCallId) return null
    appendToolCallArguments(state, toolCallId, delta)
    return this.syncPatch(state)
  }

  private onResponseDone(
    state: TurnState,
    loopId: string,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] | null {
    state.responseDone = true
    this.applyStreamTiming(state, payload)
    const model = optStr(payload.model)
    if (model) state.model = model
    if (typeof payload.usage === "object" && payload.usage !== null) {
      state.usage = { ...(payload.usage as Record<string, unknown>) }
    }
    // apply tool calls from full response
    const toolCalls = payload.tool_calls
    if (Array.isArray(toolCalls)) {
      for (const raw of toolCalls) {
        if (typeof raw !== "object" || raw === null) continue
        const tc = raw as Record<string, unknown>
        const fn = (tc.function ?? {}) as Record<string, unknown>
        const toolName = String(fn.name ?? "")
        const displayName =
          String(tc.display_name ?? "") || this.displayNameResolver(toolName)
        upsertToolCall(
          state,
          String(tc.id ?? ""),
          toolName,
          displayName,
          String(fn.arguments ?? ""),
        )
      }
    }

    if (!applyResponseBlockOrder(state, payload.response_blocks) && "content" in payload) {
      replaceTextContent(state, completedResponseText(payload.content))
    }

    const isNativeProviderResponse = typeof payload.provider === "string" && payload.provider !== ""
    if (
      state.toolCalls.length === 0 ||
      (isNativeProviderResponse &&
        state.toolCalls.every(
          (toolCall) => toolCall.status !== "pending" && toolCall.status !== "awaiting_answer",
        ))
    ) {
      const childParent = this.answeredChildParents.get(loopId)
      if (childParent) {
        this.answeredChildParents.delete(loopId)
        const parentTurn =
          this.activeTurns.get(childParent.parentLoopName) ??
          this.latestTurns.get(childParent.parentLoopName)
        applyChildResultToParent(
          parentTurn,
          childParent.parentToolCallId,
          completedResponseText(payload.content),
        )
      }
      const updates = this.finalize(loopId, "completed") ?? []
      return childParent
        ? [...updates, ...this.collectLoopUpdates(childParent.parentLoopName)]
        : updates
    }
    return this.syncPatch(state)
  }

  private applyFirstTokenDelivery(
    state: TurnState,
    payload: Record<string, unknown>,
  ): void {
    this.applyStreamTiming(state, payload)
    const firstTokenMs = payload.first_token_ms
    if (state.firstTokenMs === null && typeof firstTokenMs === "number" && firstTokenMs >= 0) {
      state.firstTokenMs = Math.round(firstTokenMs)
    }
    const duration = payload.first_token_delivery_ms
    if (state.firstTokenDeliveryMs === null && typeof duration === "number" && duration >= 0) {
      state.firstTokenDeliveryMs = duration
    }
  }

  private applyStreamTiming(
    state: TurnState,
    payload: Record<string, unknown>,
  ): void {
    if (typeof payload.first_token_ms === "number" && payload.first_token_ms >= 0) {
      state.firstTokenMs = Math.round(payload.first_token_ms)
    }
    if (
      typeof payload.stream_duration_ms === "number" &&
      payload.stream_duration_ms >= 0
    ) {
      state.streamDurationMs = Math.round(payload.stream_duration_ms)
    }
    // 只有生产者上报的真实请求区间才写进投影；缺失时保持 null（#2581 A1/I1）。
    if (typeof payload.started_at === "string" && payload.started_at) {
      state.modelStartedAt = payload.started_at
      state.modelStartedAtReported = true
    }
    if (typeof payload.duration_ms === "number" && payload.duration_ms >= 0) {
      state.modelDurationMs = Math.round(payload.duration_ms)
    }
  }

  private onToolResultDone(
    state: TurnState,
    loopId: string,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] | null {
    const toolCallId = String(payload.tool_call_id ?? "")
    const streamedResult = state.toolCalls.find((toolCall) => toolCall.id === toolCallId)?.result
    const content =
      payload.content_from_deltas === true ? (streamedResult ?? "") : payload.content ?? ""
    const status = payload.is_error === true ? "error" : toolStatusFromResult(content)
    const rawDuration = payload.duration_ms
    const durationMs =
      typeof rawDuration === "number" && rawDuration >= 0
        ? Math.round(rawDuration)
        : null
    const ranInParallel =
      typeof payload.ran_in_parallel === "boolean" ? payload.ran_in_parallel : null

    const sl = sourceLoopFor(state.loopId, this.loopDescriptions)
    const startedAt = typeof payload.started_at === "string" && payload.started_at ? payload.started_at : null
    applyToolResult(state, toolCallId, content, status, durationMs, ranInParallel, sl, startedAt)
    attachToolEvidence(state.toolCalls.find((call) => call.id === toolCallId), payload.evidence)
    const pendingChild = [...this.pendingChildPauses.values()].find(
      (pause) => pause.parentLoopName === loopId && pause.parentToolCallId === toolCallId,
    )
    if (pendingChild) {
      applyChildPauseToParent(
        state,
        toolCallId,
        pendingChild.childLoopName,
        pendingChild.childToolCallId,
        pendingChild.description,
        this.displayNameResolver,
      )
    }

    // Native providers may emit a completed tool item before the final text
    // item of the same turn. Their explicit llm:response:done is the terminal
    // event; finalizing here would drop the following content delta.
    const isNativeProviderResult = typeof payload.provider === "string" && payload.provider !== ""
    if (!isNativeProviderResult && this.shouldFinalizeAfterToolResults(state)) {
      return this.finalize(loopId, "completed")
    }
    return this.syncPatch(state)
  }

  private onToolResultDelta(
    state: TurnState,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] | null {
    appendToolResultDelta(
      state,
      String(payload.tool_call_id ?? ""),
      String(payload.content ?? ""),
      payload.content_reset === true,
    )
    return this.syncPatch(state)
  }

  private onToolUi(
    state: TurnState,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] | null {
    const toolCallId = String(payload.tool_call_id ?? "")
    const ui = payload.ui
    if (toolCallId && typeof ui === "object" && ui !== null) {
      state.blocks.push({
        type: "tool_ui",
        content: ui,
        tool_call_id: toolCallId,
      })
    }
    return this.syncPatch(state)
  }

  private onToolBridge(
    state: TurnState,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] | null {
    const bridge = payload.bridge
    if (typeof bridge !== "object" || bridge === null) return null
    const toolCallId = String(payload.tool_call_id ?? "")
    // A command without an owning tool call is still delivered by
    // AgentSession from the raw event, but it has no chat display projection.
    if (!toolCallId || !state.toolCalls.some((toolCall) => toolCall.id === toolCallId)) return null
    state.blocks.push({
      type: "tool_bridge",
      content: bridge,
      delivery_id: String(payload.delivery_id ?? "") || null,
      tool_call_id: toolCallId,
    })
    return this.syncPatch(state)
  }

  private onToolApprovalRequired(
    state: TurnState,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] | null {
    const toolCallId = String(payload.tool_call_id ?? "")
    const toolName = String(payload.tool_name ?? "")
    const displayName = this.displayNameResolver(toolName)
    upsertToolCall(state, toolCallId, toolName, displayName, "")
    const relatedToolCallId = String(payload.related_tool_call_id ?? "")
    if (relatedToolCallId && relatedToolCallId !== toolCallId) {
      const related = state.toolCalls.find((toolCall) => toolCall.id === relatedToolCallId)
      if (related) related.status = "awaiting_answer"
    }
    return this.syncPatch(state)
  }

  private onChildPause(
    state: TurnState,
    loopId: string,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] | null {
    const pauseToolData = payload.pause_tool_data
    if (typeof pauseToolData !== "object" || pauseToolData === null)
      return this.syncPatch(state)

    const ptd = pauseToolData as Record<string, unknown>
    const sourceLoop = ptd.source_loop as Record<string, unknown> | undefined
    if (typeof sourceLoop === "object" && sourceLoop) {
      const slName = String(sourceLoop.name ?? "")
      const slDesc = optStr(sourceLoop.description)
      if (slName && slDesc) this.loopDescriptions.set(slName, slDesc)
    }

    const { childLoopName, childToolCallId, description } =
      normalizeChildPause(payload as Record<string, unknown>)

    if (!childToolCallId) return this.syncPatch(state)

    const existing = this.pendingChildPauses.get(childToolCallId)
    const parentLoopName = String(
      payload.parent_loop_name ?? existing?.parentLoopName ?? "root",
    )
    const parentToolCallId = String(
      payload.parent_fork_tool_call_id ?? existing?.parentToolCallId ?? "",
    )
    const resolvedChildLoopName =
      String(payload.child_loop_name ?? "") || existing?.childLoopName || childLoopName || loopId

    this.pendingChildPauses.set(childToolCallId, {
      parentLoopName,
      parentToolCallId,
      childLoopName: resolvedChildLoopName,
      childToolCallId,
      description: description || existing?.description || "",
    })

    // apply to child
    applyAskUserPauseToTurn(
      state,
      ptd,
      childToolCallId,
      resolvedChildLoopName,
      this.pendingChildPauses.get(childToolCallId)!.description,
      this.displayNameResolver,
    )

    // apply to parent
    const parentTurn =
      this.activeTurns.get(parentLoopName) ?? this.latestTurns.get(parentLoopName)
    if (parentTurn) {
      applyChildPauseToParent(
        parentTurn,
        parentToolCallId,
        resolvedChildLoopName,
        childToolCallId,
        this.pendingChildPauses.get(childToolCallId)!.description,
        this.displayNameResolver,
      )
    }

    return this.collectLoopUpdates(loopId, parentLoopName)
  }

  private onChatEnd(
    state: TurnState,
    loopId: string,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] | null {
    const status = String(payload.status ?? "completed")
    let askPause = false

    const pauseToolData = payload.pause_tool_data
    if (typeof pauseToolData === "object" && pauseToolData !== null) {
      const ptd = pauseToolData as Record<string, unknown>
      const pauseToolName = String(ptd.name ?? "")
      const normalized = pauseToolName.includes(":")
        ? pauseToolName.split(":").pop()!
        : pauseToolName
      const sourceLoop = ptd.source_loop as Record<string, unknown> | undefined

      if (typeof sourceLoop === "object" && sourceLoop) {
        const slName = String(sourceLoop.name ?? "")
        const slDesc = optStr(sourceLoop.description)
        if (slName && slDesc) this.loopDescriptions.set(slName, slDesc)

        if (status === "paused" && slName) {
          askPause = true
          applyChildPauseToParent(
            state,
            String(ptd.parent_fork_tool_call_id ?? ""),
            slName,
            String(ptd.tool_call_id ?? ""),
            slDesc ?? "",
            this.displayNameResolver,
          )

          const childTurn = this.activeTurns.get(slName)
          if (childTurn) {
            applyAskUserPauseToTurn(
              childTurn,
              ptd,
              String(ptd.tool_call_id ?? ""),
              slName,
              slDesc ?? "",
              this.displayNameResolver,
            )
          }
        }
      } else if (status === "paused" && normalized === "AskUserQuestion") {
        askPause = true
        applyAskUserPauseToTurn(
          state,
          ptd,
          String(ptd.tool_call_id ?? ""),
          "",
          "",
          this.displayNameResolver,
        )
      }
    }

    const finalStatus = (
      { completed: "completed", paused: "paused", failed: "failed", interrupted: "interrupted" } as Record<string, TurnProjection["status"]>
    )[status]

    if (!finalStatus) return null
    if (finalStatus === "failed") this.dropIncompleteToolCalls(state)
    if (!this.activeTurns.has(loopId)) {
      this.pendingMemoryRefs.delete(loopId)
    }
    return this.finalize(loopId, askPause ? "completed" : finalStatus)
  }

  private onAgentEnd(
    state: TurnState | null,
    loopId: string,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] | null {
    const ok = payload.ok !== false
    this.settleSubagentRun(loopId, payload)
    if (payload.run_status === "paused") {
      return state ? this.finalize(loopId, "completed") : null
    }
    const status = ok ? "done" : "error"
    const title = `Agent: ${payload.description ?? payload.skill_id ?? "agent"}`
    const detail = optStr(payload.error)
    const metadata = {
      skill_id: optStr(payload.skill_id),
      description: optStr(payload.description),
      parent_fork_tool_call_id: optStr(payload.parent_fork_tool_call_id),
      ...(typeof payload.run_status === "string" ? { run_status: payload.run_status } : {}),
      ok,
    }
    if (state) {
      if (!ok) this.dropIncompleteToolCalls(state)
      state.blocks.push(buildSystemNotificationBlock("agent:end", status, title, detail, metadata))
      return this.finalize(loopId, ok ? "completed" : "failed")
    }
    const turn = buildSystemNotificationTurn(
      this.nextSeq(), this.nextTurnId("agent:end"), loopId, "agent:end", status, title, detail, metadata,
    )
    return [{ kind: "upsert", turn }]
  }

  private settleSubagentRun(
    loopId: string,
    payload: Record<string, unknown>,
  ): void {
    const active = this.activeSubagentRuns.get(loopId)
    this.activeSubagentRuns.delete(loopId)
    const parentToolCallId = optStr(payload.parent_fork_tool_call_id)
    if (!parentToolCallId) return
    const rawDuration = payload.run_duration_ms
    const durationMs =
      typeof rawDuration === "number" && rawDuration >= 0 ? Math.round(rawDuration) : null
    const rawStatus = optStr(payload.run_status)
    const status: RunTiming["status"] =
      rawStatus === "failed" ||
      rawStatus === "cancelled" ||
      rawStatus === "paused" ||
      rawStatus === "incomplete"
        ? rawStatus
        : payload.ok === false
          ? "failed"
          : "completed"
    const run: RunTiming = {
      run_id: active?.runId ?? optStr(payload.run_id) ?? loopId,
      scope: "subagent",
      loop_id: loopId,
      started_at: active?.startedAt ?? optStr(payload.run_started_at),
      duration_ms: durationMs,
      status,
    }
    const seen = new Set<TurnProjection>()
    for (const turn of [...this.latestTurns.values(), ...this.turnsById.values()]) {
      if (seen.has(turn)) continue
      seen.add(turn)
      const toolCall = turn.tool_calls.find((item) => item.id === parentToolCallId)
      if (!toolCall) continue
      toolCall.subagent_runs = [...(toolCall.subagent_runs ?? []), run]
    }
  }

  private dropIncompleteToolCalls(state: TurnState): void {
    if (state.responseDone) return
    state.toolCalls = []
    state.blocks = state.blocks.filter((block) => block.type !== "tool_use")
  }

  private onCompaction(
    eventType: string,
    loopId: string,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] | null {
    const compactionId = String(payload.compaction_id ?? "")
    if (!compactionId) return null

    let current = {
      ...(this.activeCompactions.get(compactionId) ?? {}),
      ...payload,
      loop_id: loopId,
    }

    let status: TurnProjection["status"]
    switch (eventType) {
      case "compaction:start":
        status = "streaming"
        this.activeCompactions.set(compactionId, current)
        this.failedCompactions.delete(compactionId)
        break
      case "compaction:end":
        status = "completed"
        this.activeCompactions.delete(compactionId)
        break
      case "compaction:abort":
        status = "interrupted"
        this.activeCompactions.delete(compactionId)
        break
      case "compaction:error":
        status = "failed"
        this.activeCompactions.delete(compactionId)
        this.failedCompactions.set(compactionId, { ...current })
        break
      default:
        status = "streaming"
        this.activeCompactions.set(compactionId, current)
    }

    // 降级为截断时 compaction:error 后面紧跟着 compaction:end，若让 end 覆盖，
    // 用户就再也看不到这次整理失败过。failed 是终态：同一个 compaction_id 一旦
    // 失败就保持失败，下一轮压缩是新的 compaction_id，不受影响。
    const failed = this.failedCompactions.get(compactionId)
    if (failed && status !== "failed") {
      current = { ...failed, ...current }
      status = "failed"
    }

    const turn = buildCompactionTurn(this.nextSeq(), compactionId, loopId, status, current)
    return [{ kind: "upsert", turn }]
  }

  // --- Internal helpers ---

  private syncPatch(state: TurnState): ProjectionUpdate[] {
    const turn = snapshot(state, this.nextSeq(), "streaming")
    this.latestTurns.set(state.loopId, turn)
    this.turnsById.set(turn.turn_id, turn)
    this.lastTurnIds.set(state.loopId, turn.turn_id)
    return [{ kind: "upsert", turn }]
  }

  private finalize(
    loopId: string,
    status: TurnProjection["status"],
  ): ProjectionUpdate[] | null {
    const state = this.activeTurns.get(loopId)
    if (!state) return null
    this.activeTurns.delete(loopId)
    const turn = snapshot(state, this.nextSeq(), status)
    this.lastTurnIds.set(loopId, turn.turn_id)
    this.latestTurns.set(loopId, turn)
    this.turnsById.set(turn.turn_id, turn)
    return [{ kind: "upsert", turn }]
  }

  private shouldFinalizeAfterToolResults(state: TurnState): boolean {
    if (state.toolCalls.length === 0) return true
    if (state.toolCalls.some((tc) => tc.status === "pending")) return false
    return !state.toolCalls.some((tc) => {
      const normalized = tc.tool_name.includes(":")
        ? tc.tool_name.split(":").pop()!
        : tc.tool_name
      return PAUSE_TOOL_NAMES.has(normalized)
    })
  }

  private collectLoopUpdates(
    ...loopIds: (string | undefined | null)[]
  ): ProjectionUpdate[] {
    const updates: ProjectionUpdate[] = []
    for (const loopId of loopIds) {
      if (!loopId) continue
      const state = this.activeTurns.get(loopId)
      if (state) {
        updates.push(...this.syncPatch(state))
        continue
      }
      const proj = this.latestTurns.get(loopId)
      if (proj) {
        const updated = { ...proj, sequence: this.nextSeq() }
        this.latestTurns.set(loopId, updated)
        updates.push({ kind: "upsert", turn: updated })
      }
    }
    return updates
  }

  private nextSeq(): number {
    return ++this.seq
  }

  private nextTurnId(prefix: string): string {
    this.syntheticCounter++
    const hex = Math.random().toString(16).slice(2, 10)
    return `${prefix}:${this.syntheticCounter}:${hex}`
  }
}

// --- Utility functions ---

function optStr(value: unknown): string | null {
  if (value == null || value === "") return null
  return String(value)
}

function toolNameFromPayload(payload: Record<string, unknown>): string {
  const fn = payload.function
  if (typeof fn === "object" && fn !== null) {
    return String((fn as Record<string, unknown>).name ?? "")
  }
  return String(payload.tool_name ?? "")
}

function toolArgsFromPayload(payload: Record<string, unknown>): string {
  const fn = payload.function
  if (typeof fn === "object" && fn !== null) {
    return String((fn as Record<string, unknown>).arguments ?? "")
  }
  return ""
}

function changedPaths(value: unknown): { paths?: string[] } {
  if (!Array.isArray(value)) return {}
  const paths = value.filter((item): item is string => typeof item === "string" && item !== "")
  return paths.length ? { paths } : {}
}
