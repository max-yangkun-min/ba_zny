import { describe, expect, it } from "vitest"
import type { ChatMessage } from "../../schemas/message"
import {
  RECENT_RESIDENT_TURNS,
  buildMessageListBlockIndexes,
  buildMessageListBlocks,
  findStablePrefixEnd,
  getRenderBlockPersistentId,
  selectActiveTurnAtViewportPosition,
  snapshotMessageListRenderPlan,
  startIndexOfLastNCompleteTurns,
} from "./message-list-blocks"

function message(
  role: ChatMessage["role"],
  entryId: string | undefined,
  content = entryId ?? role,
  extra: Partial<ChatMessage> = {},
): ChatMessage {
  return {
    role,
    content,
    entry_id: entryId,
    status: "completed",
    loop_name: "root",
    ...extra,
  }
}

function completeTurns(count: number) {
  return Array.from({ length: count }, (_, index) => [
    message("user", `user-${index + 1}`),
    message("assistant", `assistant-${index + 1}`),
  ]).flat()
}

function blocks(messages: ChatMessage[], sessionIsStreaming = false) {
  return buildMessageListBlocks({
    messages,
    agentLoopNames: new Set(),
    sessionIsStreaming,
  })
}

describe("message list block planning", () => {
  it("只把最近八个完整 turn 留在常驻尾部", () => {
    const renderBlocks = blocks(completeTurns(10))

    expect(RECENT_RESIDENT_TURNS).toBe(8)
    expect(startIndexOfLastNCompleteTurns(renderBlocks, 8)).toBe(4)
    expect(findStablePrefixEnd(renderBlocks)).toBe(4)
    expect(renderBlocks.slice(0, 4).map(getRenderBlockPersistentId)).toEqual([
      "user-1",
      "assistant-1",
      "user-2",
      "assistant-2",
    ])
  })

  it("streaming、pending 和缺持久 ID 的 block 永远不会进入虚拟前缀", () => {
    const withStreaming = blocks([
      ...completeTurns(10),
      message("user", "user-11"),
      message("assistant", "assistant-11", "streaming", { status: "streaming" }),
    ])
    expect(findStablePrefixEnd(withStreaming)).toBe(4)
    expect(withStreaming.at(-1)).toMatchObject({
      type: "assistant_turn",
      persistentId: "assistant-11",
      isStreaming: true,
    })

    const withPending = blocks([...completeTurns(10), message("user", "user-11")], true)
    expect(withPending.at(-1)).toMatchObject({
      type: "assistant_turn",
      persistentId: null,
      isStreaming: true,
    })

    const missingIdBeforeRecentTurns = blocks([
      message("error", undefined, "空会话错误"),
      ...completeTurns(10),
    ])
    expect(findStablePrefixEnd(missingIdBeforeRecentTurns)).toBe(0)
  })

  it("compaction 与 planning divider 只在有真实 entry ID 时可进入前缀", () => {
    const renderBlocks = blocks([
      message("user", "user-0"),
      message("assistant", "assistant-0"),
      message("assistant", "compact-1", "压缩", {
        kind: "compaction",
        compaction: { compaction_id: "compact-1" },
      }),
      message("assistant", "planning-enter", JSON.stringify({ from: "executing", to: "planning" }), {
        kind: "mode_change",
      }),
      ...completeTurns(9),
    ])

    expect(renderBlocks.slice(0, 4).map((block) => block.type)).toEqual([
      "message",
      "assistant_turn",
      "compaction",
      "planning_divider",
    ])
    expect(renderBlocks.slice(0, 4).map(getRenderBlockPersistentId)).toEqual([
      "user-0",
      "assistant-0",
      "compact-1",
      "planning-enter",
    ])
  })

  it("流式完成态沿用同一持久 key，足够新 turn 到达后才转入前缀", () => {
    const streamingMessages = [
      message("user", "user-1"),
      message("assistant", "assistant-1", "回答中", { status: "streaming" }),
    ]
    const streamingBlock = blocks(streamingMessages)[1]
    const completedMessages = [
      message("user", "user-1"),
      message("assistant", "assistant-1", "回答完成"),
      ...completeTurns(8).map((item, index) => ({
        ...item,
        entry_id: `${item.entry_id}-later-${index}`,
      })),
    ]
    const completedBlocks = blocks(completedMessages)

    expect(streamingBlock).toMatchObject({ key: "assistant-1", isStreaming: true })
    expect(completedBlocks[1]).toMatchObject({ key: "assistant-1", isStreaming: false })
    expect(findStablePrefixEnd(completedBlocks)).toBe(2)
  })

  it("assistant 内所有 entry 都映射到同一个全局 blockIndex", () => {
    const renderBlocks = blocks([
      message("user", "user-1"),
      message("assistant", "assistant-1a"),
      message("assistant", "assistant-1b"),
      message("assistant", "assistant-1c"),
    ])
    const { entryIdToBlockIndex, turnIdToBlockIndex } =
      buildMessageListBlockIndexes(renderBlocks)

    expect(entryIdToBlockIndex.get("assistant-1a")).toBe(1)
    expect(entryIdToBlockIndex.get("assistant-1b")).toBe(1)
    expect(entryIdToBlockIndex.get("assistant-1c")).toBe(1)
    expect(turnIdToBlockIndex.get("chat-turn-1")).toBe(1)
  })

  it("render plan snapshot 保留全局索引与完整完成态", () => {
    const renderBlocks = blocks(completeTurns(2))
    expect(snapshotMessageListRenderPlan(renderBlocks)).toEqual(
      renderBlocks.map((block, globalIndex) => ({
        type: block.type,
        persistentId: block.persistentId,
        globalIndex,
        messages: block.type === "assistant_turn" ? block.messages : [block.message],
        isStreaming: false,
      })),
    )
  })
})

describe("15% active turn semantics", () => {
  it("两个长 turn 同时可见时随 15% 线选择最近项", () => {
    expect(
      selectActiveTurnAtViewportPosition({
        visibleTurns: [
          { turnId: "turn-1", top: -400, bottom: 700 },
          { turnId: "turn-2", top: 210, bottom: 900 },
        ],
        containerTop: 0,
        containerBottom: 1000,
        fallbackTurnId: "turn-2",
      }),
    ).toBe("turn-2")

    expect(
      selectActiveTurnAtViewportPosition({
        visibleTurns: [
          { turnId: "turn-1", top: 80, bottom: 1180 },
          { turnId: "turn-2", top: 620, bottom: 1320 },
        ],
        containerTop: 0,
        containerBottom: 1000,
        fallbackTurnId: "turn-2",
      }),
    ).toBe("turn-1")
  })

  it("跟随流式滚动的小幅抖动不会让高亮项来回跳", () => {
    // 停在底部时同一帧内 turn.top 会被推下去再拉回来，两个候选距离本就接近。
    const frames = [
      [
        { turnId: "turn-1", top: 120, bottom: 900 },
        { turnId: "turn-2", top: 184, bottom: 980 },
      ],
      [
        { turnId: "turn-1", top: 96, bottom: 880 },
        { turnId: "turn-2", top: 160, bottom: 960 },
      ],
    ]

    let active: string | null = "turn-2"
    for (const visibleTurns of [...frames, ...frames, ...frames]) {
      active = selectActiveTurnAtViewportPosition({
        visibleTurns,
        containerTop: 0,
        containerBottom: 1000,
        fallbackTurnId: "turn-2",
        currentTurnId: active,
      })
      expect(active).toBe("turn-2")
    }
  })

  it("高亮项被真正甩开时仍然会切换", () => {
    expect(
      selectActiveTurnAtViewportPosition({
        visibleTurns: [
          { turnId: "turn-1", top: 140, bottom: 900 },
          { turnId: "turn-2", top: 600, bottom: 980 },
        ],
        containerTop: 0,
        containerBottom: 1000,
        fallbackTurnId: "turn-2",
        currentTurnId: "turn-2",
      }),
    ).toBe("turn-1")
  })
})
