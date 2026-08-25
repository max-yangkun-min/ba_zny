import { contentPreview, isHiddenInternalMessage } from "../../lib/chat"
import type { ChatMessage, ToolCallInfo } from "../../schemas/message"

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
      anchorId: string | null
    })
  | AssistantTurnRenderBlock
  | (RenderBlockBase & { type: "context"; message: ChatMessage })
  | (RenderBlockBase & { type: "compaction"; message: ChatMessage })
  | (RenderBlockBase & {
      type: "planning_divider"
      kind: "enter" | "exit"
      message: ChatMessage
    })
  | (RenderBlockBase & {
      type: "workflow_run"
      /** 触发这次运行的 workflow:run 工具调用。 */
      toolCall: ToolCallInfo
    })

export type WorkflowRunBlockInput = {
  toolCall: ToolCallInfo
  /** 触发消息的 timestamp,决定块插到对话时间线的哪个位置。 */
  startedAt?: string
  isStreaming: boolean
}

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
  return sessionIsStreaming && lastMessage?.role === "user"
}

/** 从同一份消息序列生成唯一的渲染计划，流式和历史加载都复用它。 */
export function buildMessageListBlocks({
  messages,
  agentLoopNames,
  sessionIsStreaming,
  showContexts = true,
  workflowRuns = [],
}: {
  messages: ChatMessage[]
  agentLoopNames: ReadonlySet<string>
  sessionIsStreaming: boolean
  showContexts?: boolean
  workflowRuns?: readonly WorkflowRunBlockInput[]
}): RenderBlock[] {
  const visible = messages.filter((message) => {
    const loopName = message.loop_name ?? "root"
    if (loopName !== "root") return false
    if (agentLoopNames.has(loopName)) return false
    if (isHiddenInternalMessage(message)) return false
    if (message.kind === "context") return showContexts && Boolean(message.context)
    if (message.kind === "compaction") return true
    return message.role !== "tool" || getPlanningDividerKind(message) !== null
  })


  const blocks: RenderBlock[] = []
  let assistantBuffer: ChatMessage[] = []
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
  }

  for (const message of visible) {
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
      const persistentId = message.entry_id ?? null
      blocks.push({
        type: "context",
        message,
        key: persistentId ?? `context-${blocks.length}`,
        persistentId,
        isStreaming: false,
      })
      continue
    }

    if (message.role === "assistant") {
      assistantBuffer.push(message)
      continue
    }

    flushAssistant()
    const persistentId = message.entry_id ?? null
    if (message.role === "user") {
      lastUserPreview = getMessagePreview(message)
      pendingUserEntryId = persistentId
    }
    blocks.push({
      type: "message",
      message,
      key: message.render_id ?? persistentId ?? `${message.role}-${blocks.length}`,
      persistentId,
      anchorId: persistentId ? `chat-entry-${persistentId}` : null,
      isStreaming: message.status === "streaming",
    })
  }

  flushAssistant()

  if (sessionIsStreaming) {
    const last = blocks[blocks.length - 1]
    if (last?.type === "assistant_turn") {
      last.isStreaming = true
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
            status: "streaming",
            loop_name: "root",
          },
        ],
        key: pendingKey,
        // pending 的 ID 只在前端临时存在，不能进入虚拟器的持久 key。
        persistentId: null,
        anchorId: `chat-turn-${assistantTurnCount}`,
        isStreaming: true,
        railTitle: lastUserPreview || "本轮回复",
        userEntryId: pendingUserEntryId,
      })
    }
  }

  // 「工作流运行」块顶层常驻(老 #1841 样式):按触发时间插进对话时间线,不藏在
  // 执行过程折叠里。倒序遍历——多个块落在同一插入点时保持时间正序。
  for (const run of [...workflowRuns].reverse()) {
    const block: RenderBlock = {
      type: "workflow_run",
      toolCall: run.toolCall,
      key: `workflow-run-${run.toolCall.id}`,
      persistentId: `workflow-run-${run.toolCall.id}`,
      isStreaming: run.isStreaming,
    }
    blocks.splice(workflowInsertIndex(blocks, run.startedAt), 0, block)
  }

  return blocks
}

/** 一个渲染块的排序时间:assistant_turn 取最早消息的 timestamp(让工作流块落在
 * 触发它的那一轮之后,而不是被该轮后续流式消息顶到前面),其余取自身消息。 */
function blockSortTime(block: RenderBlock): string {
  if (block.type === "assistant_turn") {
    let earliest = ""
    for (const message of block.messages) {
      const ts = message.timestamp ?? ""
      if (ts && (!earliest || ts < earliest)) earliest = ts
    }
    return earliest
  }
  if (block.type === "workflow_run") return ""
  return block.message.timestamp ?? ""
}

/** workflow 块的插入位置:最后一个「时间 ≤ startedAt」的块之后;startedAt 缺失则末尾。 */
function workflowInsertIndex(blocks: RenderBlock[], startedAt?: string): number {
  if (!startedAt) return blocks.length
  let index = 0
  for (let i = 0; i < blocks.length; i += 1) {
    const time = blockSortTime(blocks[i])
    if (time && time <= startedAt) index = i + 1
  }
  return index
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

/**
 * 换掉当前高亮项所需的最小领先距离。
 *
 * 停在底部看流式回复时，新内容先把 turn 往下推、跟随滚动下一帧再把它拉回来，
 * turn.top 于是每帧来回摆动几十像素。没有这段余量时，两个距离本来就接近的
 * turn 会在每帧之间反复争到高亮，导航条看上去就是长短两条在闪。
 */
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
  /** 滚动容器已到底。 */
  atBottom?: boolean
}) {
  // 滚到底就是在看最后一轮，无条件高亮它：最后一轮很长时它的顶部远离 15%
  // 线，而上一轮的顶部可能更贴近，按距离规则高亮会错停在倒数第二条。
  // 这条直通规则也要压过下方的迟滞保护。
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
  // 视口里一个 turn 都没有时保持当前高亮：用户停在某条发言上时，流式布局抖动
  // 会让边界上的 turn 每帧在相交/不相交之间横跳；候选为空就落到 fallback（最后
  // 一轮）再弹回来，导航条就是两条在闪。只有从未高亮过时才用 fallback。
  if (bestId == null) return currentTurnId ?? fallbackTurnId
  // 当前高亮项还在视口里时，新候选要明显更近才换，抖动量不足以翻转结果。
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
      block.type === "assistant_turn"
        ? block.messages
        : block.type === "workflow_run"
          ? []
          : [block.message],
    isStreaming: block.isStreaming,
  }))
}
