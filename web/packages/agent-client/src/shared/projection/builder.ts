import type { TurnProjection } from "../../schemas/projection"
import {
  attachToolEvidence,
  applyAskUserPauseToTurn,
  applyChildPauseToParent,
  appendTextBlock,
  appendToolCallArguments,
  appendToolResultDelta,
  applyToolResult,
  buildCompactionTurn,
  buildSystemNotificationTurn,
  sourceLoopFor,
  upsertToolCall,
} from "./helpers"
import { isRecord } from "../type-guards"
import { createTurnState, PAUSE_TOOL_NAMES, snapshot, toolStatusFromResult, type TurnState } from "./state"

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
      event.type !== "chat:preparation" &&
      event.type !== "session:post_chat_followup" &&
      event.type !== "loop:tool_bridge" &&
      !event.type.startsWith("compaction:"),
  )
}

function isConversationTurn(turn: TurnProjection): boolean {
  return (
    (turn.role === "user" || turn.role === "assistant") &&
    (turn.kind ?? "message") === "message" &&
    !turn.blocks.some(
      (block) =>
        block.type === "mode_change" ||
        block.type === "plan_status" ||
        block.type === "plan_update" ||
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
      case "loop:turn":
        return this.onLoopTurn(loopId, payload)
      case "workspace:changed":
        return this.onWorkspaceChanged(loopId, payload)
      case "bg:started":
        return this.onBgStarted(loopId, payload)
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
    if (!state) return null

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
      case "chat:end":
        return this.onChatEnd(state, loopId, payload)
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
    this.activeCompactions.clear()
    this.failedCompactions.clear()
    this.seq = 0
    this.syntheticCounter = 0
  }

  /** A durable snapshot supersedes only this turn's temporary overlay. */
  acceptDurableTurn(turn: TurnProjection): void {
    this.seedSequence(turn.sequence)
    if (turn.kind === "compaction") {
      this.turnsById.set(turn.turn_id, turn)
      if (turn.status !== "streaming") this.activeCompactions.delete(turn.compaction_id ?? "")
      return
    }
    if (!isConversationTurn(turn)) return
    const active = this.activeTurns.get(turn.loop_id)
    if (active?.turnId === turn.turn_id) this.activeTurns.delete(turn.loop_id)
    this.turnsById.set(turn.turn_id, turn)
    const latest = this.latestTurns.get(turn.loop_id)
    if ((!active || active.turnId === turn.turn_id) &&
        (!latest || latest.turn_id === turn.turn_id || turn.sequence >= latest.sequence)) {
      this.latestTurns.set(turn.loop_id, turn)
      this.lastTurnIds.set(turn.loop_id, turn.turn_id)
    }
  }

  /** A closed step without a persisted message has no historical turn. */
  discardTurn(id: string): void {
    for (const [loop, state] of this.activeTurns) {
      if (state.turnId === id) this.activeTurns.delete(loop)
    }
    this.turnsById.delete(id)
    for (const [loop, latest] of this.latestTurns) {
      if (latest.turn_id === id) {
        this.latestTurns.delete(loop)
        this.lastTurnIds.delete(loop)
      }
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
      if (turn.kind === "compaction") turnsById.set(turn.turn_id, turn)
      if (!isConversationTurn(turn)) continue
      turnsById.set(turn.turn_id, turn)
      const current = latestTurns.get(turn.loop_id)
      if (!current || turn.sequence >= current.sequence) {
        latestTurns.set(turn.loop_id, turn)
      }
    }
    // History replacement must drop the same temporary overlays from the cache and the turns.
    for (const id of this.activeCompactions.keys()) {
      if (turnsById.get(`compaction:${id}`)?.status !== "streaming") {
        this.activeCompactions.delete(id)
      }
    }
    this.latestTurns = latestTurns
    this.turnsById = turnsById
  }


  private onLoopTurn(
    loopId: string,
    payload: Record<string, unknown>,
  ): ProjectionUpdate[] {
    const turnId = String(payload.turn_id ?? this.nextTurnId(`turn:${loopId}`))
    const rawCw = payload.context_window
    const contextWindow =
      typeof rawCw === "number" && rawCw > 0 ? Math.trunc(rawCw) : 0

    const state = createTurnState(turnId, loopId, {
      model: optStr(payload.model),
      contextWindow,
    })

    if (loopId === "root" && typeof payload.chat_run_id === "string" && typeof payload.run_started_at === "string") {
      state.chatRun = { run_id: payload.chat_run_id, scope: "chat", loop_id: loopId, started_at: payload.run_started_at, status: "incomplete" }
    }
    this.activeTurns.set(loopId, state)
    this.lastTurnIds.set(loopId, turnId)

    const turn = snapshot(state, this.nextSeq(), "streaming")
    this.latestTurns.set(loopId, turn)
    this.turnsById.set(turn.turn_id, turn)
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

    if (state.toolCalls.length === 0) return this.finalize(loopId, "completed")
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
    const status = payload.is_error === true ? "error" : payload._tool_pending === true ? "pending" : toolStatusFromResult(content)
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
    if (this.shouldFinalizeAfterToolResults(state)) {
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
    return this.finalize(loopId, askPause ? "completed" : finalStatus)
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
    const terminal = this.turnsById.get(`compaction:${compactionId}`)
    if (payload.maintenance_terminal === true && terminal?.status !== "streaming") return null
    // Temporary delivery can lag behind the durable terminal snapshot.
    const previous = this.turnsById.get(`compaction:${compactionId}`)
    if (eventType === "compaction:start" && previous && previous.status !== "streaming") return null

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

    const failed = this.failedCompactions.get(compactionId)
    if (failed && status !== "failed") {
      current = { ...failed, ...current }
      status = "failed"
    }

    const turn = buildCompactionTurn(this.nextSeq(), compactionId, loopId, status, current)
    this.turnsById.set(turn.turn_id, turn)
    return [{ kind: "upsert", turn }]
  }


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

  private nextSeq(): number {
    return ++this.seq
  }

  private nextTurnId(prefix: string): string {
    this.syntheticCounter++
    const hex = Math.random().toString(16).slice(2, 10)
    return `${prefix}:${this.syntheticCounter}:${hex}`
  }
}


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
