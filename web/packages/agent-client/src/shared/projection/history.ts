import { normalizeContextAttachments } from "../../schemas/context-attachments"
import { normalizeMessageRefs } from "../../schemas/plugin-refs"
import type {
  ContentBlock,
  RunTiming,
  ToolCallProjection,
  TurnProjection,
} from "../../schemas/projection"
import { inferToolStatus } from "../../schemas/message"
import { buildContextTurn } from "./context"
import { isRecord } from "../type-guards"
import { packEventNotification } from "../pack-events"
import { isToolUiCard, resolveToolUiCardContent } from "../tool-ui-card"
import {
  attachToolEvidence,
  applyAskUserPauseToTurn,
  applyChildPauseToParent,
  buildCompactionTurn,
  buildSystemNotificationTurn,
  normalizePostChatFollowup,
  restoreAnsweredAskUserJson,
  setToolCallStatus,
} from "./helpers"

export interface RawHistoryEntry {
  id?: string
  kind?: string
  loop_name?: string
  message?: Record<string, unknown>
  source?: Record<string, unknown>
  data?: Record<string, unknown>
  timestamp?: string
  [key: string]: unknown
}

type FollowupTurn = TurnProjection

/** Rebuild completed UI turns from raw persisted history entries. */
export function projectHistory(entries: RawHistoryEntry[]): TurnProjection[] {
  const turns: TurnProjection[] = []
  const compactionTurns = new Map<string, number>()
  const putCompaction = (turn: TurnProjection) => {
    const index = compactionTurns.get(turn.turn_id)
    const previous = index === undefined ? undefined : turns[index]
    if (index === undefined || !previous) { compactionTurns.set(turn.turn_id, turns.length); turns.push(turn) }
    else { turn.sequence = previous.sequence; turns[index] = turn }
  }

  const toolOwners = new Map<string, TurnProjection>()
  const latestAssistantByLoop = new Map<string, TurnProjection>()
  const pendingChildPauses = new Map<
    string,
    { childLoopId: string; parentLoopId: string; parentToolCallId: string }
  >()
  const childPauseEntries: Array<{
    childToolCallId: string
    pauseToolData: Record<string, unknown>
    description: string
  }> = []
  const answeredToolCallIds = new Set<string>()
  const turnEntryAliases = new Map<string, TurnProjection>()
  let latestRootMessage: FollowupTurn | null = null
  let latestRootAssistant: TurnProjection | null = null
  let sequence = 0

  for (const entry of entries) {
    const kind = String(entry.kind ?? "")
    const loopId = String(entry.loop_name ?? "root")
    const id = String(entry.id ?? `history-${sequence + 1}`)
    if (kind === "turn_timing" && isRecord(entry.data)) {
      const turnId = typeof entry.data.turn_id === "string" ? entry.data.turn_id : ""
      const duration = numberOrNull(entry.data.first_token_delivery_ms)
      const target = turnEntryAliases.get(turnId)
      if (target && duration !== null) target.first_token_delivery_ms = duration
      continue
    }
    if (kind === "run_timing" && isRecord(entry.data)) {
      const data = entry.data
      if (data.scope === "subagent") {
        const parentToolCallId = String(data.parent_fork_tool_call_id ?? "")
        const duration = numberOrNull(data.duration_ms)
        const rawStatus = String(data.status ?? "completed")
        const status: RunTiming["status"] =
          rawStatus === "failed" ||
          rawStatus === "cancelled" ||
          rawStatus === "paused" ||
          rawStatus === "incomplete"
            ? rawStatus
            : "completed"
        for (const turn of turns) {
          const toolCall = turn.tool_calls.find((item) => item.id === parentToolCallId)
          if (!toolCall) continue
          toolCall.subagent_runs = [
            ...(toolCall.subagent_runs ?? []),
            {
              run_id: String(data.run_id ?? ""),
              scope: "subagent",
              loop_id: loopId,
              started_at:
                typeof data.started_at === "string" ? data.started_at : null,
              duration_ms: duration,
              status,
            },
          ]
          break
        }
      }
      continue
    }
    if (kind === "post_chat_followup" && isRecord(entry.data)) {
      const assistantEntryId = String(entry.data.assistant_entry_id ?? "")
      if (
        latestRootMessage?.role === "assistant" &&
        latestRootMessage.turn_id === assistantEntryId
      ) {
        const followup = normalizePostChatFollowup(entry.data, assistantEntryId)
        if (followup) latestRootMessage.post_chat_followup = followup
      }
      continue
    }
    if ((kind === "run_start" || kind === "run_end") && entry.economical_compaction === true) {
      const id = String(entry.run_id ?? "")
      if (!id) continue
      const index = compactionTurns.get(`compaction:${id}`)
      if (kind === "run_end" && (index === undefined || turns[index]?.status !== "streaming")) continue
      putCompaction(buildCompactionTurn(++sequence, id, loopId,
        kind === "run_start" ? "streaming" : entry.status === "failed" ? "failed" : entry.status === "interrupted" ? "interrupted" : "completed",
        { compaction_id: id, trigger: "auto", started_at: entry.timestamp, reason: entry.finish_reason }))
      continue
    }
    if (kind === "context") {
      const turn = buildContextTurn(entry, sequence + 1)
      if (turn) {
        sequence += 1
        turns.push(turn)
      }
      continue
    }
    if (kind === "message" && isRecord(entry.message)) {
      const message = entry.message
      const role = String(message.role ?? "")
      if (role === "tool") {
        const toolCallId = String(message.tool_call_id ?? "")
        const owner = toolOwners.get(toolCallId)
        const toolCall = owner?.tool_calls.find((item) => item.id === toolCallId)
        if (owner && toolCall) {
          toolCall.status = message._error
            ? "error"
            : message._tool_pending === true ? "pending" : inferToolStatus(String(message.content ?? ""))
          toolCall.result = message.content ?? ""
          attachToolEvidence(toolCall, message._evidence)
          const duration = numberOrNull(message._duration_ms)
          if (duration !== null) toolCall.duration_ms = duration
          if (typeof message._started_at === "string") {
            toolCall.started_at = message._started_at
          }
          if (message._ran_in_parallel === true) toolCall.ran_in_parallel = true
          const existing = owner.blocks.find(block => block.type === "tool_result" && block.tool_call_id === toolCallId)
          if (existing) existing.content = message.content ?? ""
          else owner.blocks.push({ type: "tool_result", content: message.content ?? "", tool_call_id: toolCallId })
        }
        continue
      }
      if (role !== "user" && role !== "assistant" && role !== "system") continue

      const toolCalls = role === "assistant" && !message._error
        ? buildToolCalls(message.tool_calls)
        : []
      const blocks = buildBlocks(message, toolCalls)
      if (role === "user" && message._start_reason === "background-completion") {
        blocks.push({ type: "system_notification", content: { notification_type: "bg:wakeup" } })
      }
      const packEvent = role === "user" ? packEventNotification(message._pack_event) : null
      if (packEvent) blocks.push(packEvent)
      const turn: FollowupTurn = {
        id,
        sequence: ++sequence,
        turn_id: id,
        loop_id: loopId,
        kind: "message",
        role,
        client_request_id: stringOrNull(entry.client_request_id),
        status: message._error
          ? "failed"
          : message._interrupted
            ? "interrupted"
            : "completed",
        blocks,
        tool_calls: toolCalls,
        model: stringOrNull(message.model),
        usage: isRecord(message._usage) ? { ...message._usage } : null,
        duration_ms: numberOrNull(message._duration_ms),
        first_token_ms: numberOrNull(message._first_token_ms),
        stream_duration_ms: numberOrNull(message._stream_duration_ms),
        started_at:
          typeof message._started_at === "string"
            ? message._started_at
            : typeof entry.timestamp === "string"
              ? entry.timestamp
              : undefined,
        has_reported_timing: typeof message._started_at === "string",
        parent_fork_tool_call_id: stringOrNull(message._parent_fork_tool_call_id),
      }

      if (role === "user") {
        const refs = normalizeMessageRefs(message.refs)
        if (refs.length) turn.refs = refs
        turn.context_attachments = normalizeContextAttachments(message.context_attachments)
      }

      if (
        loopId === "root" &&
        (role === "user" || role === "assistant")
      ) {
        latestRootMessage = turn
      }
      turns.push(turn)
      turnEntryAliases.set(id, turn)
      if (role === "assistant") latestAssistantByLoop.set(loopId, turn)
      if (loopId === "root") {
        if (role === "assistant") latestRootAssistant = turn
        else if (role === "user") latestRootAssistant = null
      }
      for (const toolCall of toolCalls) toolOwners.set(toolCall.id, turn)
      continue
    }

    if (kind === "tool_result") {
      const data = entry.data ?? {}
      const toolCallId = String(data.tool_call_id ?? "")
      const owner = toolOwners.get(toolCallId) ?? findLatestAssistant(turns, loopId)
      if (owner && toolCallId) {
        const rawContent = data.content
        const content =
          typeof rawContent === "string"
            ? rawContent
            : Array.isArray(rawContent)
              ? rawContent
              : String(rawContent ?? "")
        const status = data.is_error === true
          ? "error"
          : data._tool_pending === true ? "pending" : inferToolStatus(typeof content === "string" ? content : JSON.stringify(content))
        setToolCallStatus(owner, toolCallId, status, content, null)
        if (!owner.blocks.some((block) => block.type === "tool_result" && block.tool_call_id === toolCallId)) {
          owner.blocks.push({ type: "tool_result", content, tool_call_id: toolCallId })
        }
      }
      continue
    }

    if (kind === "workflow_step") {
      const data = entry.data ?? {}
      const toolCallId = String(data.tool_call_id ?? "")
      const owner = toolOwners.get(toolCallId) ?? findLatestAssistant(turns, loopId)
      if (owner && toolCallId) {
        const index = owner.tool_calls.findIndex((call) => call.id === toolCallId)
        if (index >= 0) {
          const call = owner.tool_calls[index]
          owner.tool_calls[index] = {
            ...call,
            workflow_steps: [
              ...(call.workflow_steps ?? []),
              {
                step_id: String(data.step_id ?? ""),
                desc: String(data.desc ?? ""),
                step_kind: String(data.step_kind ?? "step"),
                status: String(data.status ?? "done"),
                output: String(data.output ?? ""),
                ...(typeof data.seq === "number" ? { seq: data.seq } : {}),
                ...(typeof data.log_seq === "number" ? { log_seq: data.log_seq } : {}),
              },
            ],
          }
        }
      }
      continue
    }

    if (kind === "mode_change") {
      turns.push(markerTurn(id, ++sequence, loopId, "mode_change", entry.data ?? {}))
    } else if (kind === "workspace_change") {
      const change = isRecord(entry.data) ? entry.data : {}
      const source = stringOrNull(change.source) ?? ""
      const projectName = stringOrNull(change.project_name) ?? ""
      const fromPath = stringOrNull(change.from) ?? ""
      const toPath = stringOrNull(change.to) ?? ""
      const filesCopied =
        typeof change.files_copied === "number" ? change.files_copied : 0
      turns.push(
        buildSystemNotificationTurn(
          ++sequence,
          id,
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
      )
    } else if (kind === "plan_status") {
      const data = entry.data ?? {}
      turns.push(
        markerTurn(id, ++sequence, loopId, "plan_status", {
          plan_yaml: data.plan_yaml ?? "",
          statuses: data.statuses ?? data._statuses ?? {},
        }),
      )
    } else if (kind === "tool_ui" || kind === "tool_bridge") {
      const data = entry.data ?? {}
      const toolCallId = String(data.tool_call_id ?? "")
      const owner = kind === "tool_bridge"
        ? (toolCallId ? toolOwners.get(toolCallId) : undefined)
        : toolOwners.get(toolCallId) ?? findLatestAssistant(turns, loopId)
      const rawContent = kind === "tool_ui" ? data.ui : data.bridge
      // History is a pure replay: archived HTML may be rendered again, but a
      // resource URI must never trigger a fresh MCP/resource fetch on refresh.
      // Explicit local file references instead point to the current file.
      const fileReference = isToolUiCard(rawContent)
        && resolveToolUiCardContent(rawContent)?.type === "resource-file"
      const content = kind === "tool_ui" && isRecord(rawContent)
        ? { ...rawContent, ...(!fileReference ? { archived: true } : {}) }
        : rawContent
      if (owner && content !== undefined) {
        owner.blocks.push({
          type: kind,
          content,
          ...(kind === "tool_bridge" ? { delivery_id: id } : {}),
          tool_call_id: toolCallId || null,
        })
      }
    } else if (kind === "compaction" || kind === "tool_result_archive") {
      const data = entry.data ?? {}
      const compactionId = String(data.compaction_id ?? entry.id ?? `history-${sequence + 1}`)
      let content = isRecord(entry.message) ? entry.message.content : undefined
      if (kind === "tool_result_archive") {
        const archivedCount = Array.isArray(data.archived_files) ? data.archived_files.length : 0
        content = typeof data.summary === "string" && data.summary
          ? data.summary
          : `<compaction-summary>\n已归档 ${archivedCount} 个大型工具结果。\n</compaction-summary>`
      }
      putCompaction(
        buildCompactionTurn(++sequence, compactionId, loopId,
          data.status === "interrupted" ? "interrupted" : data.status === "failed" ? "failed" : "completed", {
          ...data,
          content,
        }),
      )
    } else if (kind === "child_pause") {
      const data = entry.data ?? {}
      const sourceLoop = isRecord(data.source_loop) ? data.source_loop : {}
      const childLoopId = String(data.child_loop_name ?? sourceLoop.name ?? "")
      const childToolCallId = String(data.child_pause_tool_call_id ?? "")
      const parentToolCallId = String(data.parent_fork_tool_call_id ?? "")
      const pauseToolData = isRecord(data.pause_tool_data) ? data.pause_tool_data : {}
      const description = String(sourceLoop.description ?? "")
      applyAskUserPauseToTurn(
        latestAssistantByLoop.get(childLoopId),
        pauseToolData,
        childToolCallId,
        childLoopId,
        description,
        (name) => name,
      )
      applyChildPauseToParent(
        latestAssistantByLoop.get(loopId),
        parentToolCallId,
        childLoopId,
        childToolCallId,
        description,
        (name) => name,
      )
      if (childToolCallId) {
        pendingChildPauses.set(childToolCallId, {
          childLoopId,
          parentLoopId: loopId,
          parentToolCallId,
        })
        childPauseEntries.push({ childToolCallId, pauseToolData, description })
      }
    } else if (kind === "ask_user_answer") {
      const data = entry.data ?? {}
      const toolCallId = String(data.tool_call_id ?? "")
      if (toolCallId) answeredToolCallIds.add(toolCallId)
      const pending = pendingChildPauses.get(toolCallId)
      if (pending) {
        restoreAnsweredAskUserJson(latestAssistantByLoop.get(pending.childLoopId), toolCallId)
        setToolCallStatus(latestAssistantByLoop.get(pending.childLoopId), toolCallId, "done", null, null)
        setToolCallStatus(
          latestAssistantByLoop.get(pending.parentLoopId),
          pending.parentToolCallId,
          "done",
          null,
          null,
        )
        pendingChildPauses.delete(toolCallId)
      } else {
        setToolCallStatus(latestAssistantByLoop.get(loopId), toolCallId, "done", null, null)
      }
      turns.push(
        markerTurn(
          id,
          ++sequence,
          loopId,
          "ask_user_answer",
          data,
          toolCallId || null,
        ),
      )
    }
  }

  for (const { childToolCallId, pauseToolData, description } of childPauseEntries) {
    const pending = pendingChildPauses.get(childToolCallId)
    if (!pending) continue
    applyAskUserPauseToTurn(
      latestAssistantByLoop.get(pending.childLoopId),
      pauseToolData,
      childToolCallId,
      pending.childLoopId,
      description,
      (name) => name,
    )
    applyChildPauseToParent(
      latestAssistantByLoop.get(pending.parentLoopId),
      pending.parentToolCallId,
      pending.childLoopId,
      childToolCallId,
      description,
      (name) => name,
    )
  }

  const rootAssistant = latestRootAssistant
  if (rootAssistant) {
    for (const toolCall of rootAssistant.tool_calls) {
      if (answeredToolCallIds.has(toolCall.id)) continue
      if (toolCall.tool_name.split(":").pop() !== "AskUserQuestion") continue
      if (toolCall.status === "error" || toolCall.status === "cancelled") continue
      const pauseArguments = parseToolArguments(toolCall.arguments)
      if (typeof toolCall.result === "string") {
        const resultArguments = parseToolArguments(toolCall.result)
        if (Array.isArray(resultArguments.questions)) {
          pauseArguments.questions = resultArguments.questions
        }
      }
      applyAskUserPauseToTurn(
        rootAssistant,
        {
          name: toolCall.tool_name,
          tool_call_id: toolCall.id,
          arguments: pauseArguments,
        },
        toolCall.id,
        "",
        "",
        (name) => name,
      )
    }
  }

  return turns
}

function parseToolArguments(value: string): Record<string, unknown> {
  if (!value) return {}
  try {
    const parsed = JSON.parse(value)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function buildToolCalls(value: unknown): ToolCallProjection[] {
  if (!Array.isArray(value)) return []
  return value.filter(isRecord).map((raw) => {
    const fn = isRecord(raw.function) ? raw.function : {}
    const name = String(fn.name ?? "")
    return {
      id: String(raw.id ?? ""),
      tool_name: name,
      display_name: String(raw.display_name ?? name),
      arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
      status: "running",
      result: null,
    }
  })
}

function buildBlocks(
  message: Record<string, unknown>,
  toolCalls: ToolCallProjection[],
): ContentBlock[] {
  const displayContent = message.role === "user" ? message._display_content : undefined
  const stored = message._blocks
  const blocks: ContentBlock[] = []
  const storedToolCallIds = new Set<string>()
  if (displayContent !== undefined) {
    blocks.push({ type: "text", content: displayContent })
  } else if (Array.isArray(stored)) {
    for (const raw of stored) {
      if (!isRecord(raw)) continue
      const type = String(raw.type ?? "")
      if (type === "thinking") blocks.push({ type, content: raw.thinking ?? raw.content ?? "" })
      if (type === "text") blocks.push({ type, content: raw.text ?? raw.content ?? "" })
      if (type === "tool_call") {
        const toolCallId = String(raw.id ?? "")
        const toolCall = toolCalls.find((candidate) => candidate.id === toolCallId)
        if (!toolCall) continue
        storedToolCallIds.add(toolCallId)
        blocks.push({
          type: "tool_use",
          content: toolCall.arguments,
          tool_call_id: toolCall.id,
          tool_name: toolCall.tool_name,
          display_name: toolCall.display_name,
        })
      }
    }
  } else if (message.content !== undefined && message.content !== "") {
    blocks.push({ type: "text", content: message.content })
  }
  for (const toolCall of toolCalls) {
    if (storedToolCallIds.has(toolCall.id)) continue
    blocks.push({
      type: "tool_use",
      content: toolCall.arguments,
      tool_call_id: toolCall.id,
      tool_name: toolCall.tool_name,
      display_name: toolCall.display_name,
    })
  }
  return blocks
}

function markerTurn(
  id: string,
  sequence: number,
  loopId: string,
  type: "mode_change" | "plan_status" | "ask_user_answer",
  content: Record<string, unknown>,
  toolCallId: string | null = null,
): TurnProjection {
  return {
    id,
    sequence,
    turn_id: id,
    loop_id: loopId,
    kind: type as TurnProjection["kind"],
    role: "system",
    status: "completed",
    blocks: [{ type, content, tool_call_id: toolCallId }],
    tool_calls: [],
    model: null,
    usage: null,
    duration_ms: 0,
  }
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && value >= 0 ? value : null
}

function findLatestAssistant(
  turns: TurnProjection[],
  loopId: string,
): TurnProjection | undefined {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]
    if (turn?.role === "assistant" && turn.loop_id === loopId) return turn
  }
  return undefined
}
