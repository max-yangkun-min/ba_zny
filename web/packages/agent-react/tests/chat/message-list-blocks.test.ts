import { describe, expect, it } from "vitest"
import { renderToStaticMarkup } from "react-dom/server"
import { createElement } from "react"
import { getContextDisplayState } from "@blade-hq/agent-client/internal"
import type { ChatMessage } from "@blade-hq/agent-client/internal"
import {
  RECENT_RESIDENT_TURNS,
  buildMessageListBlockIndexes,
  buildMessageListBlocks,
  findStablePrefixEnd,
  getRenderBlockPersistentId,
  selectActiveTurnAtViewportPosition,
  snapshotMessageListRenderPlan,
  startIndexOfLastNCompleteTurns,
} from "../../src/chat/message-list-blocks"
import { ContextCard } from "../../src/components/ContextCard"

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
  it.each([false, true])("隐藏子智能体通知并保留回合分界（流式 %s）", (streaming) => {
    const notice = (source_kind: "subagent" | "board" | "bg_bash") => message("user", source_kind, "", {
      blocks: [{ type: "system_notification", content: { title: source_kind, metadata: { source_kind, event_id: source_kind } } }],
    })
    expect(blocks([message("assistant", "before"), notice("subagent")], streaming)[0].isStreaming).toBe(false)
    expect(blocks([
      notice("board"),
      notice("bg_bash"),
      message("assistant", "before"),
      notice("subagent"),
      message("assistant", "after"),
    ], streaming).map((block) => [block.type, block.persistentId])).toEqual([
      ["message", "board"], ["message", "bg_bash"], ["assistant_turn", "before"], ["assistant_turn", "after"],
    ])
  })

  it.each([
    ["agent-instructions", "published"],
    ["skill-catalog", "retained"],
    ["runtime-context", "removed"],
  ])("ContextCard 按 display state 展示（%s/%s）", (kind, action) => {
    const context = {
      context_kind: kind,
      context_key: "matrix",
      context_name: kind,
      context_order: 100,
      context_action: action as "published" | "retained" | "removed",
      context_revision: `sha256:${kind}`,
      sources: [{ scope: "workspace" }],
    }
    const display = getContextDisplayState(context)
    const html = [renderToStaticMarkup(createElement(ContextCard, { context }))]

    for (const card of html) {
      expect(card).toContain(display.title)
      expect(card).toContain(display.summary)
      expect(card).toContain(display.detail)
      expect(card).not.toMatch(/source\.kind|revision|published|retained/)
    }
  })

  it("一批连续 Context 折叠成一个分组 block", () => {
    const contextMessage = (entryId: string, key: string, order: number) =>
      message("assistant", entryId, "", {
        kind: "context",
        context: {
          context_kind: "runtime-context",
          context_key: key,
          context_name: key,
          context_order: order,
          context_action: "published" as const,
          context_revision: `sha256:${key}`,
          sources: [],
        },
      })
    const injected = [
      contextMessage("context-1", "web-capabilities", 320),
      contextMessage("context-2", "environment-variables", 330),
      contextMessage("context-3", "working-directory", 340),
    ]

    const renderBlocks = blocks([...injected, message("user", "user-1", "请继续")])
    expect(renderBlocks.map((block) => block.type)).toEqual([
      "context_group",
      "message",
    ])
    expect(renderBlocks[0].key).toBe("context-1")

    // 流式中途每一步都必须是同一种块、同一个 key。类型或 key 变了 React 会重挂
    // <details>，把用户刚展开的那一行收起来。
    for (let count = 1; count <= injected.length; count += 1) {
      const partial = blocks(injected.slice(0, count))
      expect(partial.map((block) => block.type)).toEqual(["context_group"])
      expect(partial[0].key).toBe("context-1")
    }
  })

  it("Context 只产出 context_group 一种块，单条也不例外", () => {
    const renderBlocks = blocks([
      message("assistant", "context-solo", "", {
        kind: "context",
        context: {
          context_kind: "date-info",
          context_key: "today",
          context_name: "date-info",
          context_order: 140,
          context_action: "published",
          context_revision: "sha256:date",
          sources: [],
        },
      }),
    ])

    expect(renderBlocks.map((block) => block.type)).toEqual(["context_group"])
  })

  it("Context 单独生成卡片 block，不落入用户消息 block", () => {
    const renderBlocks = blocks([
      message("assistant", "context-1", "", {
        kind: "context",
        context: {
          context_kind: "runtime-context",
          context_key: "session-runtime",
          context_name: "runtime-context",
          context_order: 300,
          context_action: "published",
          context_revision: "sha256:runtime",
          sources: [],
        },
      }),
      message("user", "user-1", "请继续"),
    ])

    expect(renderBlocks.map((block) => block.type)).toEqual(["context_group", "message"])
  })

  it("只在上一轮助手回复后插入 context 视觉分割线", () => {
    const renderBlocks = blocks([
      message("user", "user-1", "第一轮"),
      message("assistant", "assistant-1", "最终回复"),
      message("assistant", "context-1", "", {
        kind: "context",
        context: {
          context_kind: "runtime-context",
          context_key: "session-runtime",
          context_name: "runtime-context",
          context_order: 300,
          context_action: "published",
          context_revision: "sha256:runtime",
          sources: [],
        },
      }),
      message("user", "user-2", "第二轮"),
    ])

    expect(renderBlocks.map((block) => block.type)).toEqual([
      "message",
      "assistant_turn",
      "context_divider",
      "context_group",
      "message",
    ])
    expect(blocks([
      message("user", "user-1", "第一轮"),
      message("assistant", "assistant-1", "最终回复"),
      message("assistant", "context-1", "", {
        kind: "context",
        context: {
          context_kind: "runtime-context",
          context_key: "session-runtime",
          context_name: "runtime-context",
          context_order: 300,
          context_action: "published",
          context_revision: "sha256:runtime",
          sources: [],
        },
      }),
      message("user", "user-2", "第二轮"),
    ], true).slice(0, 5).map((block) => block.type)).toEqual([
      "message",
      "assistant_turn",
      "context_divider",
      "context_group",
      "message",
    ])
  })

  it("用户消息使用乐观阶段保留下来的稳定渲染 key", () => {
    const renderBlocks = blocks([
      message("user", "server-user-1", "你好", { render_id: "local-user-request-1" }),
    ])

    expect(renderBlocks[0]).toMatchObject({
      type: "message",
      key: "local-user-request-1",
      persistentId: "server-user-1",
      anchorId: "chat-entry-server-user-1",
    })
  })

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

  it("assistant turn 记住本轮用户发言的 entry_id，供导航跳转到用户发言", () => {
    const renderBlocks = blocks([
      message("user", "user-1"),
      message("assistant", "assistant-1"),
      message("assistant", "compact-1", "压缩", {
        kind: "compaction",
        compaction: { compaction_id: "compact-1" },
      }),
      message("assistant", "assistant-2"),
    ])

    expect(renderBlocks[1]).toMatchObject({
      type: "assistant_turn",
      userEntryId: "user-1",
    })
    expect(renderBlocks[3]).toMatchObject({
      type: "assistant_turn",
      userEntryId: null,
    })

    const withPending = blocks([message("user", "user-2")], true)
    expect(withPending.at(-1)).toMatchObject({
      type: "assistant_turn",
      userEntryId: "user-2",
    })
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
        messages:
          block.type === "assistant_turn" || block.type === "context_group"
            ? block.messages
            : block.type === "context_divider"
              ? []
              : [block.message],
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

  it("视口里没有任何 turn 时保持当前高亮，不回落到最后一轮", () => {
    expect(
      selectActiveTurnAtViewportPosition({
        visibleTurns: [],
        containerTop: 0,
        containerBottom: 1000,
        fallbackTurnId: "turn-9",
        currentTurnId: "turn-3",
      }),
    ).toBe("turn-3")

    expect(
      selectActiveTurnAtViewportPosition({
        visibleTurns: [{ turnId: "turn-3", top: 1200, bottom: 1800 }],
        containerTop: 0,
        containerBottom: 1000,
        fallbackTurnId: "turn-9",
        currentTurnId: "turn-3",
      }),
    ).toBe("turn-3")

    expect(
      selectActiveTurnAtViewportPosition({
        visibleTurns: [],
        containerTop: 0,
        containerBottom: 1000,
        fallbackTurnId: "turn-9",
        currentTurnId: null,
      }),
    ).toBe("turn-9")
  })

  it("滚到底部时无条件高亮最后一轮，即使上一轮更贴近 15% 线", () => {
    expect(
      selectActiveTurnAtViewportPosition({
        visibleTurns: [
          { turnId: "turn-1", top: 100, bottom: 700 },
          { turnId: "turn-2", top: 720, bottom: 980 },
        ],
        containerTop: 0,
        containerBottom: 1000,
        fallbackTurnId: "turn-2",
        currentTurnId: "turn-1",
        atBottom: true,
      }),
    ).toBe("turn-2")

    expect(
      selectActiveTurnAtViewportPosition({
        visibleTurns: [
          { turnId: "turn-1", top: 100, bottom: 700 },
          { turnId: "turn-2", top: 720, bottom: 980 },
        ],
        containerTop: 0,
        containerBottom: 1000,
        fallbackTurnId: "turn-2",
        currentTurnId: "turn-1",
        atBottom: false,
      }),
    ).toBe("turn-1")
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

it("后台唤醒保留卡片位置，但不充当助手回复的用户回溯锚点", () => {
  const wake = message("user", "wake", "<system-notification>后台任务已结束</system-notification>", {
    blocks: [{ type: "system_notification", content: { notification_type: "bg:wakeup" } }],
  })
  const blocks = buildMessageListBlocks({
    messages: [wake, message("assistant", "reply", "处理完毕")],
    agentLoopNames: new Set(), sessionIsStreaming: false,
  })
  expect(blocks).toHaveLength(2)
  expect(blocks[0].type).toBe("message")
  expect(blocks[1].type).toBe("assistant_turn")
  if (blocks[1].type === "assistant_turn") {
    expect(blocks[1].userEntryId).toBeNull()
    expect(blocks[1].railTitle).not.toContain("system-notification")
  }
})

it("相邻的独立根执行分开显示，新执行开始时保留上一轮终态", () => {
  const first: ChatMessage = {
    role: "assistant", content: "第一轮",
    chat_run: { scope: "chat", loop_id: "root", run_id: "r1", status: "completed", duration_ms: 1204 },
  }
  const next: ChatMessage = {
    role: "assistant", content: "第二轮",
    chat_run: { scope: "chat", loop_id: "root", run_id: "r2", status: "incomplete", started_at: "2026-11-26T10:00:00Z" },
  }
  expect(blocks([first], true)[0].isStreaming).toBe(false)
  expect(blocks([first, next], true).map(b => b.isStreaming)).toEqual([false, true])
  const pending = blocks([first, { ...next, role: "user" }], true).at(-1)
  expect(pending).toMatchObject({ type: "assistant_turn", isStreaming: true, messages: [{ chat_run: next.chat_run }] })
})
