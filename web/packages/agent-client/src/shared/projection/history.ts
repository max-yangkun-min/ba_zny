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
  // Native daemon providers persist their tool item and final assistant text
  // as separate history entries. Keep track of those tool-item turns so the
  // refresh projection can restore the same assistant turn shown by the live
  // event stream.
  const nativeToolTurns = new Set<TurnProjection>()
  const turnEntryAliases = new Map<string, TurnProjection>()
  let latestRootMessage: FollowupTurn | null = null
  // root loop 最后一条 assistant turn，用于收尾时恢复未作答的提问。
  // 用户发言会清空它：此时提问已经被文字回复带过去了，不该再变回可作答。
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
      // 子运行区间挂在父工具调用上，仅作外层展示；用户轮区间只供统计折叠使用。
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
            : inferToolStatus(String(message.content ?? ""))
          toolCall.result = message.content ?? ""
          attachToolEvidence(toolCall, message._evidence)
          const duration = numberOrNull(message._duration_ms)
          if (duration !== null) toolCall.duration_ms = duration
          if (typeof message._started_at === "string") {
            toolCall.started_at = message._started_at
          }
          if (message._ran_in_parallel === true) toolCall.ran_in_parallel = true
          owner.blocks.push({
            type: "tool_result",
            content: message.content ?? "",
            tool_call_id: toolCallId,
          })
        }
        continue
      }
      if (role !== "user" && role !== "assistant" && role !== "system") continue

      // _error 只属于 LLM 断流时保存的部分 assistant 消息，里面的
      // canonical tool_calls 可能仍是半截参数。和 live chat:end failed
      // 保持一致，不把它们恢复成待执行工具；正文、reasoning 和耗时仍保留。
      const toolCalls = role === "assistant" && !message._error
        ? buildToolCalls(message.tool_calls)
        : []
      const blocks = buildBlocks(message, toolCalls)
      if (role === "user" && message._start_reason === "background-completion") {
        blocks.push({ type: "system_notification", content: { notification_type: "bg:wakeup" } })
      }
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
        // 模型请求区间来自持久化字段；旧会话缺失时为 null，不用落盘时刻冒充（#2581 A1）。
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
        // fork 子会话的父锚点:历史里落在消息级 _parent_fork_tool_call_id。丢掉它,
        // 刷新后工作流步骤 fork 就配不回 workflow:run 工具调用(普通 Agent fork 有
        // root Agent 工具调用兜底配对,工作流 fork 没有,子智能体卡会整体消失)。
        parent_fork_tool_call_id: stringOrNull(message._parent_fork_tool_call_id),
      }

      if (role === "user") {
        const refs = normalizeMessageRefs(message.refs)
        if (refs.length) turn.refs = refs
        turn.context_attachments = normalizeContextAttachments(message.context_attachments)
      }

      const isNativeToolEntry =
        role === "assistant" &&
        Array.isArray(message.tool_calls) &&
        message.tool_calls.some(
          (toolCall) => isRecord(toolCall) && typeof toolCall.provider === "string",
        )
      const previousTurn = turns[turns.length - 1]
      if (
        role === "assistant" &&
        previousTurn?.role === "assistant" &&
        previousTurn.loop_id === loopId &&
        nativeToolTurns.has(previousTurn)
      ) {
        nativeToolTurns.delete(previousTurn)
        previousTurn.blocks.push(...turn.blocks)
        previousTurn.tool_calls.push(...turn.tool_calls)
        previousTurn.status = turn.status
        previousTurn.model = turn.model ?? previousTurn.model
        previousTurn.usage = turn.usage ?? previousTurn.usage
        // 与 Python 侧 build_turns_from_history 的折叠规则保持一致，否则流式与
        // 历史会给出不同的时长和起点。时长用「非空且非 0 才覆盖」，Python/Go 的
        // `or` 语义如此，`??` 会让一个已测量的 0ms 覆盖掉真实时长。
        if (turn.duration_ms) previousTurn.duration_ms = turn.duration_ms
        previousTurn.first_token_ms = turn.first_token_ms ?? previousTurn.first_token_ms
        previousTurn.stream_duration_ms =
          turn.stream_duration_ms ?? previousTurn.stream_duration_ms
        // 起点优先取生产者上报的真实值；先到的条目可能只有落盘回落。
        if (turn.has_reported_timing) {
          previousTurn.started_at = turn.started_at
          previousTurn.has_reported_timing = true
        } else if (!previousTurn.has_reported_timing) {
          previousTurn.started_at = previousTurn.started_at ?? turn.started_at
        }
        // A folded native turn is identified by its terminal persisted entry,
        // matching post-chat follow-up and feedback keys. Earlier entry IDs
        // stay private aliases for annotations such as turn timing.
        previousTurn.id = turn.id
        previousTurn.turn_id = turn.turn_id
        if (isNativeToolEntry) nativeToolTurns.add(previousTurn)
        turnEntryAliases.set(id, previousTurn)
        if (loopId === "root") latestRootMessage = previousTurn as FollowupTurn
        latestAssistantByLoop.set(loopId, previousTurn)
        continue
      }

      if (
        loopId === "root" &&
        (role === "user" || role === "assistant")
      ) {
        latestRootMessage = turn
      }
      turns.push(turn)
      turnEntryAliases.set(id, turn)
      if (isNativeToolEntry) nativeToolTurns.add(turn)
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
          : inferToolStatus(typeof content === "string" ? content : JSON.stringify(content))
        setToolCallStatus(owner, toolCallId, status, content, null)
        if (!owner.blocks.some((block) => block.type === "tool_result" && block.tool_call_id === toolCallId)) {
          owner.blocks.push({ type: "tool_result", content, tool_call_id: toolCallId })
        }
      }
      continue
    }

    if (kind === "workflow_step") {
      // 固定流程解释执行落史的一步:挂到发起 workflow:run 的 tool_call 上,
      // 与服务端投影(_history_dispatch._attach_workflow_step)保持同构。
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
      // Standalone bridge commands have no display owner. They are restored
      // through the command log and must not be attached to an unrelated
      // latest assistant turn merely because it happens to be nearby.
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
      turns.push(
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
        // 与实时投影 onAskUserAnswer 一致：作答后子回路提问的参数恢复成模型原始的紧凑 JSON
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

  // The parent Agent result is persisted after child_pause. Its done status
  // must not replace an unanswered child's awaiting_answer state.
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

  // AskUserQuestion 暂停时历史里会留下一条 tool 结果消息，重建时被 inferToolStatus 判成 done。
  // 未作答的提问必须还原成 awaiting_answer，否则卡片渲染成已作答、选项点不动。
  // 与后端 _history_dispatch.py 的 build_turns_from_history 收尾保持一致——两边算不出同一个
  // 结果时，流式刚置好的状态会在 chat:end 拉历史时被覆盖掉。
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
  // 平台注入的用户消息（如 Factory 项目初始化指引）会带 _display_content：
  // 完整指令给 LLM，用户只看展示文案。缺了这条会把内部提醒整段泄露到聊天区。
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
