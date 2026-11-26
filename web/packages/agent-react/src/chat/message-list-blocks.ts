import { lastChatRun, terminalChatLabel } from "./chat-run"
import { completionNotice } from "@blade-hq/agent-client/internal"
import { groupAdjacentContextRuns, isBackgroundWakeMessage } from "@blade-hq/agent-client/internal"
import { contentPreview, isHiddenInternalMessage } from "@blade-hq/agent-client/internal"
import type { ChatMessage } from "@blade-hq/agent-client/internal"

export const RECENT_RESIDENT_TURNS = 8

type RenderBlockBase = {
  key: string
  persistentId: string | null
  isStreaming: boolean
}

export type AssistantTurnRenderBlock = RenderBlockBase & {
  type: "assistant_turn"
  messages: ChatMessage[]
  anchorId: string
  railTitle: string
  /**
   * 本轮对应的用户发言 entry_id。导航条以用户发言命名，跳转也应落在用户
   * 发言上而不是智能体回复上；只给紧跟用户发言的第一个回复块，同一发言
   * 后的第二个回复块（被压缩卡/规划分隔线切开）回退到自身锚点。
   */
  userEntryId: string | null
}

export type RenderBlock =
  | (RenderBlockBase & {
      type: "message"
      message: ChatMessage
      unansweredLabel?: string
      anchorId: string | null
    })
  | AssistantTurnRenderBlock
  | (RenderBlockBase & { type: "context_group"; messages: ChatMessage[] })
  | (RenderBlockBase & { type: "context_divider" })
  | (RenderBlockBase & { type: "compaction"; message: ChatMessage })
  | (RenderBlockBase & {
      type: "planning_divider"
      kind: "enter" | "exit"
      message: ChatMessage
    })

function parseModeChange(message: ChatMessage): { from: string; to: string } | null {
  if (message.kind !== "mode_change" || typeof message.content !== "string") {
    return null
  }
  try {
    const parsed = JSON.parse(message.content) as { from?: unknown; to?: unknown }
    if (typeof parsed.from === "string" && typeof parsed.to === "string") {
      return { from: parsed.from, to: parsed.to }
    }
  } catch {}
  return null
}

function getPlanningDividerKind(message: ChatMessage): "enter" | "exit" | null {
  const modeChange = parseModeChange(message)
  if (modeChange?.to === "planning") return "enter"
  if (modeChange?.from === "planning") return "exit"
  return null
}

function getMessagePreview(message: ChatMessage) {
  return contentPreview(message.content, 42)
}

function getAssistantTurnPreview(messages: ChatMessage[]) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const preview = getMessagePreview(messages[index])
    if (preview) return preview
  }
  return "本轮回复"
}

export function shouldAppendPendingAssistantTurn(
  sessionIsStreaming: boolean,
  lastMessage: ChatMessage | undefined,
) {
  return sessionIsStreaming && lastMessage?.role === "user" && (!lastMessage.chat_run || lastMessage.chat_run.status === "incomplete")
}

function hasAssistantReply(block: RenderBlock | undefined) {
  return block?.type === "assistant_turn" && block.messages.some((message) => {
    if (typeof message.content === "string") return message.content.trim().length > 0
    return message.content != null
  })
}

/** 从同一份消息序列生成唯一的渲染计划，流式和历史加载都复用它。 */
export function buildMessageListBlocks({
  messages,
  agentLoopNames,
  sessionIsStreaming,
  showContexts = true,
}: {
  messages: ChatMessage[]
  agentLoopNames: ReadonlySet<string>
  sessionIsStreaming: boolean
  showContexts?: boolean
}): RenderBlock[] {
  const visible = messages.filter((message) => {
    const loopName = message.loop_name ?? "root"
    if (loopName !== "root") return false
    if (agentLoopNames.has(loopName)) return false
    if (isHiddenInternalMessage(message) && !isBackgroundWakeMessage(message)) return false
    if (message.kind === "context") return showContexts && Boolean(message.context)
    if (message.kind === "compaction" || message.kind === "plan_update" || message.kind === "plan_status") return true
    return message.role !== "tool" || getPlanningDividerKind(message) !== null
  })


  const blocks: RenderBlock[] = []
  let contextBuffer: ChatMessage[] = []
  // Keep only the last input for an interrupted/failed run with no reply.
  const unanswered = new Map<string, Extract<RenderBlock, { type: "message" }> | null>()
  let assistantBuffer: ChatMessage[] = []
  let bufferRunId: string | undefined
  let assistantTurnCount = 0
  let lastUserPreview = ""
  let pendingUserEntryId: string | null = null

  const flushAssistant = () => {
    if (assistantBuffer.length === 0) return

    assistantTurnCount += 1
    const messagesInTurn = assistantBuffer
    const first = messagesInTurn[0]
    const persistentId = first.entry_id ?? null
    const isStreaming = messagesInTurn.some((message) => message.status === "streaming")
    blocks.push({
      type: "assistant_turn",
      messages: messagesInTurn,
      key: persistentId ?? `assistant-${assistantTurnCount}`,
      persistentId,
      anchorId: `chat-turn-${assistantTurnCount}`,
      isStreaming,
      railTitle: lastUserPreview || getAssistantTurnPreview(messagesInTurn),
      userEntryId: pendingUserEntryId,
    })
    pendingUserEntryId = null
    assistantBuffer = []
    bufferRunId = undefined
  }

  // 一批上下文注入折叠成一行。会话首轮会一次注入十几个原子，逐条一行会把
  // 真正的对话挤出屏幕。
  //
  // 相邻判定用 agent-client 的 groupAdjacentContextRuns，和调试日志、SDK 卡片
  // 共用同一份；这里只按它给的分组落块。**不要**在这里另写一套相邻判定，
  // 否则以后改边界规则时两边会静默分叉。
  //
  // 只产出 context_group 一种块，单条也不例外：流式时第二条到达会让同一个 key
  // 的行从单条卡片变成分组卡片，React 看到组件类型变了就重挂 <details>，
  // 用户刚展开的行会被收起来。
  const flushContexts = () => {
    if (contextBuffer.length === 0) return
    const messagesInGroup = contextBuffer
    contextBuffer = []
    if (hasAssistantReply(blocks.at(-1))) {
      blocks.push({
        type: "context_divider",
        key: `context-divider-${messagesInGroup[0].entry_id ?? blocks.length}`,
        persistentId: null,
        isStreaming: false,
      })
    }
    const persistentId = messagesInGroup[0].entry_id ?? null
    blocks.push({
      type: "context_group",
      messages: messagesInGroup,
      key: persistentId ?? `context-group-${blocks.length}`,
      persistentId,
      isStreaming: false,
    })
  }

  const contextRunStarts = new Set(
    groupAdjacentContextRuns(
      visible.map((message) =>
        message.kind === "context" && message.context ? message.context.context_kind : null,
      ),
    ).map((run) => run[0]),
  )

  for (let visibleIndex = 0; visibleIndex < visible.length; visibleIndex += 1) {
    const message = visible[visibleIndex]
    if (contextRunStarts.has(visibleIndex) || message.kind !== "context") {
      flushContexts()
    }
    const dividerKind = getPlanningDividerKind(message)
    if (dividerKind) {
      flushAssistant()
      const persistentId = message.entry_id ?? null
      blocks.push({
        type: "planning_divider",
        kind: dividerKind,
        message,
        key: persistentId ?? `${dividerKind}-${blocks.length}`,
        persistentId,
        isStreaming: message.status === "streaming",
      })
      continue
    }

    if (message.kind === "compaction") {
      flushAssistant()
      const persistentId = message.entry_id ?? null
      blocks.push({
        type: "compaction",
        message,
        key: persistentId ?? `compaction-${blocks.length}`,
        persistentId,
        isStreaming: message.status === "streaming",
      })
      continue
    }

    if (message.kind === "context" && message.context) {
      flushAssistant()
      contextBuffer.push(message)
      continue
    }

    const notice = completionNotice(message.blocks)
    if (notice?.source.source_kind === "subagent") {
      flushAssistant()
      continue
    }

    if (message.role === "assistant" && !notice) {
      if (message.chat_run && bufferRunId && bufferRunId !== message.chat_run.run_id) flushAssistant()
      if (message.chat_run) bufferRunId = message.chat_run.run_id
      if (message.chat_run && terminalChatLabel(message.chat_run)) unanswered.set(message.chat_run.run_id, null)
      assistantBuffer.push(message)
      continue
    }

    flushAssistant()
    const persistentId = message.entry_id ?? null
    if (message.role === "user" && !isHiddenInternalMessage(message)) {
      lastUserPreview = getMessagePreview(message)
      pendingUserEntryId = persistentId
    }
    const block: Extract<RenderBlock, { type: "message" }> = {
      type: "message",
      message,
      key: message.render_id ?? persistentId ?? `${message.role}-${blocks.length}`,
      persistentId,
      anchorId: persistentId ? `chat-entry-${persistentId}` : null,
      isStreaming: message.status === "streaming",
    }
    blocks.push(block)
    if (message.role === "user" && message.chat_run && terminalChatLabel(message.chat_run) && unanswered.get(message.chat_run.run_id) !== null) {
      unanswered.set(message.chat_run.run_id, block)
    }
  }

  flushAssistant()
  flushContexts()

  if (sessionIsStreaming && completionNotice(visible.at(-1)?.blocks)?.source.source_kind !== "subagent") {
    const last = blocks[blocks.length - 1]
    if (last?.type === "assistant_turn") {
      const run = lastChatRun(last.messages)
      last.isStreaming = !run || run.status === "incomplete"
    } else if (
      shouldAppendPendingAssistantTurn(
        sessionIsStreaming,
        last?.type === "message" ? last.message : undefined,
      )
    ) {
      assistantTurnCount += 1
      const pendingKey = `pending-assistant-${last.key}`
      blocks.push({
        type: "assistant_turn",
        messages: [
          {
            role: "assistant",
            content: "",
            entry_id: pendingKey,
            ...(last.type === "message" && last.message.chat_run?.status === "incomplete"
              ? { chat_run: last.message.chat_run } : {}),
            status: "streaming",
            loop_name: "root",
          },
        ],
        key: pendingKey,
        persistentId: null,
        anchorId: `chat-turn-${assistantTurnCount}`,
        isStreaming: true,
        railTitle: lastUserPreview || "本轮回复",
        userEntryId: pendingUserEntryId,
      })
    }
  }

  for (const block of unanswered.values()) {
    if (block) block.unansweredLabel = terminalChatLabel(block.message.chat_run) ?? undefined
  }
  return blocks
}

export function getRenderBlockPersistentId(block: RenderBlock) {
  return block.persistentId
}

/**
 * 完整 turn 从上一个 assistant turn 之后开始，到当前已完成 assistant turn 结束。
 * 返回最近 N 个完整 turn 的起点；更靠后的流式/pending 内容自然落入常驻尾部。
 */
export function startIndexOfLastNCompleteTurns(blocks: RenderBlock[], count: number) {
  if (count <= 0) return blocks.length
  const completedAssistantIndexes = blocks.flatMap((block, index) =>
    block.type === "assistant_turn" && !block.isStreaming ? [index] : [],
  )
  if (completedAssistantIndexes.length <= count) return 0

  const firstRecentAssistantIndex =
    completedAssistantIndexes[completedAssistantIndexes.length - count]
  let previousAssistantIndex = -1
  for (let index = 0; index < firstRecentAssistantIndex; index += 1) {
    if (blocks[index].type === "assistant_turn") previousAssistantIndex = index
  }
  return previousAssistantIndex + 1
}

export function findStablePrefixEnd(
  blocks: RenderBlock[],
  recentResidentTurns = RECENT_RESIDENT_TURNS,
) {
  const recentStart = startIndexOfLastNCompleteTurns(blocks, recentResidentTurns)
  for (let index = 0; index < recentStart; index += 1) {
    const block = blocks[index]
    if (getRenderBlockPersistentId(block) === null || block.isStreaming) return index
  }
  return recentStart
}

/**
 * 目录刷新信号：窗口里**最后一条**用户发言的稳定 entry id。
 *
 * 与 SDK 的 `latestUserSpeechEntryId`（agent-react 的 use-turn-navigation.ts）同一
 * 判据、同一名称，输入不同：那边拿投影轮，这边拿渲染好的消息。两边都只认"最新
 * 一条"，因为往前翻页补进的更早发言不改变目录的结尾，用"窗口里全部发言"当信号
 * 会把正在进行的定位判成过期。
 *
 * AskUserQuestion 的回答在列表里也渲染成用户发言（entry id 就是它自己），所以算一条。
 */
export function latestUserSpeechEntryId(messages: ChatMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if ((message.loop_name ?? "root") !== "root") continue
    if (message.role === "user") return message.entry_id ?? null
  }
  return null
}

export function buildMessageListBlockIndexes(blocks: RenderBlock[]) {
  const entryIdToBlockIndex = new Map<string, number>()
  const turnIdToBlockIndex = new Map<string, number>()

  blocks.forEach((block, blockIndex) => {
    if (block.type === "assistant_turn") {
      turnIdToBlockIndex.set(block.anchorId, blockIndex)
      for (const message of block.messages) {
        if (message.entry_id) entryIdToBlockIndex.set(message.entry_id, blockIndex)
      }
      return
    }
    if (block.persistentId) entryIdToBlockIndex.set(block.persistentId, blockIndex)
  })

  return { entryIdToBlockIndex, turnIdToBlockIndex }
}

export type VisibleTurnRect = {
  turnId: string
  top: number
  bottom: number
}

const ACTIVE_TURN_SWITCH_MARGIN_PX = 32

/** 判定“已滚到底”的容差：浏览器 scrollTop 按物理像素取整会留 1-2px 残差。 */
export const NAV_AT_BOTTOM_EPSILON_PX = 4

/** 按原有 viewport 15% 位置语义，从已相交的 turn 中选择导航高亮项。 */
export function selectActiveTurnAtViewportPosition({
  visibleTurns,
  containerTop,
  containerBottom,
  fallbackTurnId,
  currentTurnId = null,
  atBottom = false,
}: {
  visibleTurns: Iterable<VisibleTurnRect>
  containerTop: number
  containerBottom: number
  fallbackTurnId: string | null
  currentTurnId?: string | null
  atBottom?: boolean
}) {
  if (atBottom && fallbackTurnId != null) return fallbackTurnId
  const targetY = containerTop + (containerBottom - containerTop) * 0.15
  let bestId: string | null = null
  let bestDistance = Number.POSITIVE_INFINITY
  let currentDistance = Number.POSITIVE_INFINITY
  for (const turn of visibleTurns) {
    if (turn.bottom < containerTop || turn.top > containerBottom) continue
    const distance = Math.abs(turn.top - targetY)
    if (turn.turnId === currentTurnId) currentDistance = distance
    if (distance < bestDistance) {
      bestDistance = distance
      bestId = turn.turnId
    }
  }
  if (bestId == null) return currentTurnId ?? fallbackTurnId
  if (
    currentTurnId != null &&
    currentDistance !== Number.POSITIVE_INFINITY &&
    bestDistance > currentDistance - ACTIVE_TURN_SWITCH_MARGIN_PX
  ) {
    return currentTurnId
  }
  return bestId
}

/** 测试双通道最终渲染计划时忽略仅影响布局的 wrapper。 */
export function snapshotMessageListRenderPlan(blocks: RenderBlock[]) {
  return blocks.map((block, globalIndex) => ({
    type: block.type,
    persistentId: block.persistentId,
    globalIndex,
    messages:
      block.type === "assistant_turn" || block.type === "context_group"
        ? block.messages
        : block.type === "context_divider"
          ? []
          : [block.message],
    isStreaming: block.isStreaming,
  }))
}
