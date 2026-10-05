import type {
  ContentBlock,
  PendingQuestionRef,
  ToolCallProjection,
  ToolEvidence,
  TurnProjection,
} from "../../schemas/projection"
import type { TurnState } from "./state"

// --- Tool call upsert ---

export function upsertToolCall(
  state: TurnState,
  toolCallId: string,
  toolName: string,
  displayName: string,
  args: string,
): void {
  if (!toolCallId) return

  let found = false
  for (let i = 0; i < state.toolCalls.length; i++) {
    if (state.toolCalls[i].id !== toolCallId) continue
    const tc = state.toolCalls[i]
    state.toolCalls[i] = {
      ...tc,
      tool_name: toolName || tc.tool_name,
      display_name: displayName || tc.display_name,
      arguments: args || tc.arguments,
    }
    found = true
    break
  }
  if (!found) {
    state.toolCalls.push({
      id: toolCallId,
      tool_name: toolName,
      display_name: displayName,
      arguments: args,
      status: "pending",
    })
  }

  let blockFound = false
  for (let i = 0; i < state.blocks.length; i++) {
    const b = state.blocks[i]
    if (b.type !== "tool_use" || b.tool_call_id !== toolCallId) continue
    state.blocks[i] = {
      ...b,
      content: args || b.content,
      tool_name: toolName || b.tool_name,
      display_name: displayName || b.display_name,
    }
    blockFound = true
    break
  }
  if (!blockFound) {
    state.blocks.push({
      type: "tool_use",
      content: args,
      tool_call_id: toolCallId,
      tool_name: toolName || null,
      display_name: displayName || null,
    })
  }
}

// --- Tool result application ---

export function applyToolResult(
  state: TurnState,
  toolCallId: string,
  result: unknown,
  status: ToolCallProjection["status"],
  durationMs: number | null,
  ranInParallel: boolean | null,
  sourceLoop: { loop_name: string; description: string } | null,
  startedAt: string | null = null,
): void {
  let toolName = ""
  let displayName = ""
  let finalResult = result

  for (let i = 0; i < state.toolCalls.length; i++) {
    const tc = state.toolCalls[i]
    if (tc.id !== toolCallId) continue

    if (typeof result === "string") {
      finalResult = maybeEnrichAskUserResult(tc.tool_name, result, sourceLoop)
    }

    const update: Partial<ToolCallProjection> = { status, result: finalResult }
    if (durationMs != null) update.duration_ms = durationMs
    if (ranInParallel != null) update.ran_in_parallel = ranInParallel
    if (startedAt != null) update.started_at = startedAt
    state.toolCalls[i] = { ...tc, ...update }
    toolName = tc.tool_name
    displayName = tc.display_name
    break
  }

  upsertToolResultBlock(state, toolCallId, finalResult, toolName, displayName)
}

export function appendToolResultDelta(
  state: TurnState,
  toolCallId: string,
  delta: string,
  reset = false,
): void {
  if (!toolCallId || !delta) return

  let toolName = ""
  let displayName = ""
  let currentResult = ""

  for (let i = 0; i < state.toolCalls.length; i++) {
    const tc = state.toolCalls[i]
    if (tc.id !== toolCallId) continue
    toolName = tc.tool_name
    displayName = tc.display_name
    if (!reset && typeof tc.result === "string") currentResult = tc.result
    state.toolCalls[i] = { ...tc, result: currentResult + delta }
    break
  }

  for (const block of state.blocks) {
    if (block.type !== "tool_result" || block.tool_call_id !== toolCallId) continue
    if (!reset && typeof block.content === "string") currentResult = block.content
    break
  }

  upsertToolResultBlock(state, toolCallId, currentResult + delta, toolName, displayName)
}

function upsertToolResultBlock(
  state: TurnState,
  toolCallId: string,
  content: unknown,
  toolName: string,
  displayName: string,
): void {
  for (let i = 0; i < state.blocks.length; i++) {
    const block = state.blocks[i]
    if (block.type !== "tool_result" || block.tool_call_id !== toolCallId) continue
    state.blocks[i] = {
      ...block,
      content,
      tool_name: toolName || block.tool_name,
      display_name: displayName || block.display_name,
    }
    return
  }

  state.blocks.push({
    type: "tool_result",
    content,
    tool_call_id: toolCallId,
    tool_name: toolName || null,
    display_name: displayName || null,
  })
}

// --- Text block append ---

export function appendTextBlock(
  state: TurnState,
  blockType: ContentBlock["type"],
  content: unknown,
): void {
  if (content == null || content === "") return
  const text = String(content)
  const lastBlock = state.blocks[state.blocks.length - 1]
  if (lastBlock && lastBlock.type === blockType && typeof lastBlock.content === "string") {
    state.blocks[state.blocks.length - 1] = {
      ...lastBlock,
      content: lastBlock.content + text,
    }
    return
  }
  state.blocks.push({ type: blockType, content: text })
}

// --- Tool call arguments append ---

export function appendToolCallArguments(
  state: TurnState,
  toolCallId: string,
  delta: string,
): void {
  let newArgs = ""
  for (let i = 0; i < state.toolCalls.length; i++) {
    const tc = state.toolCalls[i]
    if (tc.id === toolCallId) {
      newArgs = tc.arguments + delta
      state.toolCalls[i] = { ...tc, arguments: newArgs }
      break
    }
  }
  if (!newArgs) return

  for (let i = 0; i < state.blocks.length; i++) {
    const b = state.blocks[i]
    if (b.type === "tool_use" && b.tool_call_id === toolCallId) {
      state.blocks[i] = { ...b, content: newArgs }
      break
    }
  }
}

// --- AskUserQuestion enrichment ---

function maybeEnrichAskUserResult(
  toolName: string,
  result: string,
  sourceLoop: { loop_name: string; description: string } | null,
): string {
  if (!sourceLoop) return result
  const normalized = toolName.includes(":") ? toolName.split(":").pop()! : toolName
  if (normalized !== "AskUserQuestion") return result
  try {
    const payload = JSON.parse(result)
    if (typeof payload !== "object" || payload === null) return result
    payload.source_loop = sourceLoop
    return JSON.stringify(payload)
  } catch {
    return result
  }
}

// --- System notification ---

export function buildSystemNotificationTurn(
  sequence: number,
  turnId: string,
  loopId: string,
  notificationType: string,
  status: string,
  title: string,
  detail: string | null,
  metadata: Record<string, unknown>,
): TurnProjection {
  return {
    id: turnId,
    sequence,
    turn_id: turnId,
    loop_id: loopId,
    kind: "message",
    role: "system",
    status: "completed",
    blocks: [
      {
        type: "system_notification",
        content: {
          notification_type: notificationType,
          status,
          title,
          detail,
          metadata,
        },
      },
    ],
    tool_calls: [],
    model: null,
    usage: null,
    duration_ms: 0,
  }
}

export function buildSystemNotificationBlock(
  notificationType: string,
  status: string,
  title: string,
  detail: string | null,
  metadata: Record<string, unknown>,
): ContentBlock {
  return {
    type: "system_notification",
    content: {
      notification_type: notificationType,
      status,
      title,
      detail,
      metadata,
    },
  }
}

// --- Marker turn ---

export function buildMarkerTurn(
  sequence: number,
  turnId: string,
  loopId: string,
  blockType: ContentBlock["type"],
  content: unknown,
): TurnProjection {
  return {
    id: turnId,
    sequence,
    turn_id: turnId,
    loop_id: loopId,
    kind: "message",
    role: "assistant",
    status: "completed",
    blocks: [{ type: blockType, content }],
    tool_calls: [],
    model: null,
    usage: null,
    duration_ms: 0,
  }
}

// --- Compaction turn ---

export function buildCompactionTurn(
  sequence: number,
  compactionId: string,
  loopId: string,
  status: TurnProjection["status"],
  data: Record<string, unknown>,
): TurnProjection {
  const tokensBefore = asInt(data.tokens_before)
  const tokensAfter = asInt(data.tokens_after)
  let savedRatio: number | null = null
  if (tokensBefore && tokensBefore > 0 && tokensAfter != null) {
    savedRatio = 1 - tokensAfter / tokensBefore
  } else {
    savedRatio = asFloat(data.saved_ratio)
  }
  let archivedCount = asInt(data.archived_count)
  if (archivedCount == null && Array.isArray(data.archived_files)) {
    archivedCount = data.archived_files.length
  }

  const content = data.content
  const summaryFull = compactionSummaryFull(content)
  const summaryPreview = summaryFull
    ? summaryFull
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .join(" ")
        .slice(0, 200)
    : null

  return {
    id: `compaction:${compactionId}`,
    sequence,
    turn_id: `compaction:${compactionId}`,
    loop_id: loopId,
    kind: "compaction",
    role: "system",
    status,
    blocks: [],
    tool_calls: [],
    model: null,
    usage: null,
    duration_ms: 0,
    compaction_id: compactionId,
    summary_preview: summaryPreview,
    summary_full: summaryFull,
    archived_count: archivedCount,
    archived_files: Array.isArray(data.archived_files)
      ? data.archived_files.filter(
          (item): item is Record<string, unknown> =>
            typeof item === "object" && item !== null && !Array.isArray(item),
        )
      : null,
    archived_tool_calls: Array.isArray(data.archived_tool_calls)
      ? data.archived_tool_calls.filter(
          (item): item is Record<string, unknown> =>
            typeof item === "object" && item !== null && !Array.isArray(item),
        )
      : null,
    tokens_before: tokensBefore,
    tokens_after: tokensAfter,
    saved_ratio: savedRatio,
    trigger: asTrigger(data.trigger),
    failure_reason: [data.failure_reason, data.fallback_reason, data.reason]
      .find((value): value is string => typeof value === "string" && value.length > 0) ?? null,
    fallback_applied: typeof data.fallback_applied === "boolean" ? data.fallback_applied : null,
  }
}

function compactionSummaryFull(content: unknown): string | null {
  const text = String(content ?? "")
  if (!text) return null
  const cleaned = text
    .replace("<compaction-summary>", "")
    .replace("</compaction-summary>", "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim()
  return cleaned || null
}

function asInt(value: unknown): number | null {
  if (typeof value === "boolean") return null
  if (typeof value === "number") return Math.trunc(value)
  return null
}

function asFloat(value: unknown): number | null {
  if (typeof value === "boolean") return null
  if (typeof value === "number") return value
  return null
}

function asTrigger(value: unknown): "auto" | "manual" | "forced_retry" | null {
  if (value === "auto" || value === "manual" || value === "forced_retry") return value
  return null
}

// --- Child pause helpers ---

export interface ChildPauseInfo {
  parentLoopName: string
  parentToolCallId: string
  childLoopName: string
  childToolCallId: string
  description: string
}

export function setToolCallStatus(
  turn: TurnState | TurnProjection | null | undefined,
  toolCallId: string,
  status: ToolCallProjection["status"],
  result: unknown,
  pendingQuestionRef: PendingQuestionRef | null,
): void {
  if (!turn || !toolCallId) return
  const toolCalls = "toolCalls" in turn ? turn.toolCalls : turn.tool_calls
  for (let i = 0; i < toolCalls.length; i++) {
    if (toolCalls[i].id !== toolCallId) continue
    toolCalls[i] = {
      ...toolCalls[i],
      status,
      result,
      pending_question_ref: pendingQuestionRef,
    }
    return
  }
}

export function applyAskUserPauseToTurn(
  turn: TurnState | TurnProjection | null | undefined,
  pauseToolData: Record<string, unknown>,
  toolCallId: string,
  childLoopName: string,
  description: string,
  displayNameResolver: (name: string) => string,
): void {
  if (!turn || !toolCallId) return

  const sourceLoop = childLoopName
    ? { loop_name: childLoopName, description }
    : null
  const pauseName = String(pauseToolData.name ?? "AskUserQuestion")
  const result = spacedJson(askUserResultFromPausePayload(pauseToolData, sourceLoop))

  const isTurnState = "toolCalls" in turn
  const toolCalls = isTurnState ? turn.toolCalls : turn.tool_calls
  const blocks = turn.blocks

  // upsert tool call
  const existingCall = toolCalls.find((call) => call.id === toolCallId)
  // Pause data describes the question, but the model's tool call is the source
  // of truth for its name, display name and original arguments.
  const toolName = existingCall?.tool_name || pauseName.split(":").pop() || pauseName
  const displayName = existingCall?.display_name || displayNameResolver(toolName)
  const rawArgs = existingCall?.arguments || JSON.stringify(pauseToolData.arguments ?? {})
  const args = spacedJson(rawArgs)
  let found = false
  for (let i = 0; i < toolCalls.length; i++) {
    if (toolCalls[i].id !== toolCallId) continue
    toolCalls[i] = {
      ...toolCalls[i],
      tool_name: toolName,
      display_name: displayName,
      arguments: args,
    }
    found = true
    break
  }
  if (!found) {
    toolCalls.push({
      id: toolCallId,
      tool_name: toolName,
      display_name: displayName,
      arguments: args,
      status: "pending",
    })
  }

  // upsert tool_use block
  let blockFound = false
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i].type !== "tool_use" || blocks[i].tool_call_id !== toolCallId) continue
    blocks[i] = { ...blocks[i], content: args, tool_name: toolName, display_name: displayName }
    blockFound = true
    break
  }
  if (!blockFound) {
    blocks.push({
      type: "tool_use",
      content: args,
      tool_call_id: toolCallId,
      tool_name: toolName,
      display_name: displayName,
    })
  }

  // set status
  setToolCallStatus(turn, toolCallId, "awaiting_answer", result, null)

  // upsert tool_result block
  let resultBlockFound = false
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i].type !== "tool_result" || blocks[i].tool_call_id !== toolCallId) continue
    blocks[i] = { ...blocks[i], content: result }
    resultBlockFound = true
    break
  }
  if (!resultBlockFound) {
    blocks.push({
      type: "tool_result",
      content: result,
      tool_call_id: toolCallId,
      tool_name: toolName,
      display_name: displayName,
    })
  }
}

/** Match the persisted pause projection's JSON spelling while the question is open. */
function spacedJson(value: string): string {
  try {
    const encode = (item: unknown): string => {
      if (Array.isArray(item)) return `[${item.map(encode).join(", ")}]`
      if (item && typeof item === "object") {
        return `{${Object.entries(item).map(([key, part]) => `${JSON.stringify(key)}: ${encode(part)}`).join(", ")}}`
      }
      return JSON.stringify(item) ?? "null"
    }
    return encode(JSON.parse(value))
  } catch {
    return value
  }
}

/** Answered questions use the model's compact JSON again in persisted history. */
export function restoreAnsweredAskUserJson(
  turn: TurnState | TurnProjection | null | undefined,
  toolCallId: string,
): void {
  if (!turn || !toolCallId) return
  const compact = (value: unknown): unknown => {
    if (typeof value !== "string") return value
    try { return JSON.stringify(JSON.parse(value)) } catch { return value }
  }
  const calls = "toolCalls" in turn ? turn.toolCalls : turn.tool_calls
  for (const call of calls) {
    if (call.id === toolCallId) call.arguments = compact(call.arguments) as string
  }
  for (const block of turn.blocks) {
    if (block.tool_call_id === toolCallId && (block.type === "tool_use" || block.type === "tool_result")) {
      block.content = compact(block.content)
    }
  }
}

export function applyChildPauseToParent(
  parentTurn: TurnState | TurnProjection | null | undefined,
  parentToolCallId: string,
  childLoopName: string,
  childToolCallId: string,
  description: string,
  displayNameResolver: (name: string) => string,
): void {
  if (!parentTurn || !parentToolCallId) return

  const toolCalls = "toolCalls" in parentTurn ? parentTurn.toolCalls : parentTurn.tool_calls
  const blocks = parentTurn.blocks

  const displayName =
    toolCalls.find((call) => call.id === parentToolCallId)?.display_name ||
    displayNameResolver("Agent")
  let found = false
  for (let i = 0; i < toolCalls.length; i++) {
    if (toolCalls[i].id !== parentToolCallId) continue
    toolCalls[i] = {
      ...toolCalls[i],
      tool_name: "Agent",
      display_name: displayName || toolCalls[i].display_name,
    }
    found = true
    break
  }
  if (!found) {
    toolCalls.push({
      id: parentToolCallId,
      tool_name: "Agent",
      display_name: displayName,
      arguments: "",
      status: "pending",
    })
  }

  // upsert tool_use block
  let blockFound = false
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i].type !== "tool_use" || blocks[i].tool_call_id !== parentToolCallId) continue
    blockFound = true
    break
  }
  if (!blockFound) {
    blocks.push({
      type: "tool_use",
      content: "",
      tool_call_id: parentToolCallId,
      tool_name: "Agent",
      display_name: displayName,
    })
  }

  setToolCallStatus(parentTurn, parentToolCallId, "awaiting_answer", null, {
    child_loop_name: childLoopName,
    child_tool_call_id: childToolCallId,
    description: description || null,
  })
}

export function applyChildResultToParent(
  parentTurn: TurnState | TurnProjection | null | undefined,
  parentToolCallId: string,
  result: string,
): void {
  if (!parentTurn || !parentToolCallId) return
  const toolCalls = "toolCalls" in parentTurn ? parentTurn.toolCalls : parentTurn.tool_calls
  const call = toolCalls.find((item) => item.id === parentToolCallId)
  if (!call) return
  setToolCallStatus(parentTurn, parentToolCallId, "done", result, null)
  const block = parentTurn.blocks.find(
    (item) => item.type === "tool_result" && item.tool_call_id === parentToolCallId,
  )
  if (block) {
    block.content = result
  } else {
    parentTurn.blocks.push({
      type: "tool_result",
      content: result,
      tool_call_id: parentToolCallId,
      tool_name: call.tool_name,
      display_name: call.display_name,
    })
  }
}

function askUserResultFromPausePayload(
  pauseToolData: Record<string, unknown>,
  sourceLoop: { loop_name: string; description: string } | null,
): string {
  const args =
    typeof pauseToolData.arguments === "object" && pauseToolData.arguments !== null
      ? (pauseToolData.arguments as Record<string, unknown>)
      : {}
  const payload: Record<string, unknown> = { questions: args.questions ?? [] }
  if (sourceLoop) payload.source_loop = sourceLoop
  return JSON.stringify(payload)
}

export function sourceLoopFor(
  loopId: string,
  loopDescriptions: Map<string, string>,
): { loop_name: string; description: string } | null {
  if (loopId === "root") return null
  const description = loopDescriptions.get(loopId)
  if (!description) return null
  return { loop_name: loopId, description }
}

/** 本轮交付给用户的成果：工作区里的文件，或可以打开的网址。 */
export interface FinalArtifact {
  kind: "file" | "link"
  /** file 是文件路径（相对工作目录或容器内绝对路径）；link 是 http/https 网址。 */
  target: string
  label: string
}

const MAX_FINAL_ARTIFACTS = 20

/**
 * 服务端已经清洗过一遍，这里只挡住渲染不了的形态。绝对路径要留着：会话的真实
 * 工作目录可能是项目目录或用户自己切过的目录，取文件那一层认绝对路径，在这里
 * 拦掉反而会让对的卡片消失。
 */
function normalizeFinalArtifacts(raw: unknown): FinalArtifact[] {
  if (!Array.isArray(raw)) return []
  const artifacts: FinalArtifact[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue
    const record = item as Record<string, unknown>
    const target = String(record.target ?? "").trim()
    if (!target || seen.has(target)) continue
    const isLink = /^https?:\/\//i.test(target)
    // 越界路径没有能打开它的形态，留下来只会变成点了报错的卡片。
    if (!isLink && target.split("/").includes("..")) continue
    seen.add(target)
    artifacts.push({
      kind: isLink ? "link" : "file",
      target,
      label: String(record.label ?? "").trim(),
    })
    if (artifacts.length === MAX_FINAL_ARTIFACTS) break
  }
  return artifacts
}

/**
 * Shared by the streaming and history channels — both must decide "is this
 * follow-up showable" identically. Returns null when there is nothing to show.
 */
export function normalizePostChatFollowup(
  data: Record<string, unknown>,
  assistantEntryId: string,
): {
  assistant_entry_id: string
  recaption: string
  suggestions: string[]
  final_artifacts: FinalArtifact[]
  feedback_eligible: boolean
  feedback_scope: "latest_result"
} | null {
  const raw = data.suggestions
  const suggestions: string[] = []
  if (Array.isArray(raw)) {
    for (const value of raw) {
      if (typeof value !== "string") continue
      const text = value.trim()
      if (text && !suggestions.includes(text)) suggestions.push(text)
    }
  }
  const recaption = String(data.recaption ?? "")
  const finalArtifacts = normalizeFinalArtifacts(data.final_artifacts)
  const feedbackEligible = data.feedback_eligible === true
  if (suggestions.length === 0 && !recaption && finalArtifacts.length === 0 && !feedbackEligible)
    return null
  return {
    assistant_entry_id: assistantEntryId,
    recaption,
    suggestions: suggestions.slice(0, 3),
    final_artifacts: finalArtifacts,
    feedback_eligible: feedbackEligible,
    feedback_scope: "latest_result",
  }
}

export function normalizeChildPause(
  pausePayload: Record<string, unknown>,
): {
  pauseToolData: Record<string, unknown>
  childLoopName: string
  childToolCallId: string
  description: string
} {
  const rawPtd = pausePayload.pause_tool_data
  const pauseToolData: Record<string, unknown> =
    typeof rawPtd === "object" && rawPtd !== null
      ? { ...(rawPtd as Record<string, unknown>) }
      : { ...pausePayload }

  let sourceLoop = pauseToolData.source_loop as Record<string, unknown> | undefined
  if (typeof sourceLoop !== "object" || sourceLoop === null) {
    sourceLoop = pausePayload.source_loop as Record<string, unknown> | undefined
  }

  const childLoopName =
    String(pausePayload.child_loop_name ?? "") ||
    (typeof sourceLoop === "object" && sourceLoop ? String(sourceLoop.name ?? "") : "")

  const childToolCallId =
    String(
      pausePayload.child_pause_tool_call_id ?? pauseToolData.tool_call_id ?? "",
    )

  const description =
    typeof sourceLoop === "object" && sourceLoop ? String(sourceLoop.description ?? "") : ""

  if (childLoopName && description) {
    pauseToolData.source_loop = { name: childLoopName, description }
  }

  return { pauseToolData, childLoopName, childToolCallId, description }
}

/** Copy only the trusted protocol field, never evidence embedded in output. */
export function attachToolEvidence(call: ToolCallProjection | undefined, evidence: unknown): void {
  if (!call) return
  call.evidence = call.status === "done" && Array.isArray(evidence) ? evidence as ToolEvidence[] : undefined
}
