import { beforeEach, describe, expect, it } from "vitest"
import type { QueuedMessage, SessionQueueSnapshot } from "@blade-hq/agent-client"
import { useChatStore } from "./chat-store"

function queuedItem(id: string, content: string): QueuedMessage {
  return {
    id,
    content,
    position: 0,
    version: 1,
    status: "pending",
    created_at: "2026-09-10T00:00:00Z",
    updated_at: "2026-09-10T00:00:00Z",
  }
}

function snapshot(
  sessionId: string,
  revision: number,
  items: QueuedMessage[] = [],
): SessionQueueSnapshot {
  return { session_id: sessionId, revision, paused: false, pause_reason: null, items }
}

describe("chat-store 队列快照", () => {
  beforeEach(() => {
    useChatStore.setState({ queues: {} })
  })

  it("旧 revision 快照不会覆盖更新的队列状态", () => {
    const sessionId = "s-revision"
    useChatStore.getState().setQueueSnapshot(sessionId, snapshot(sessionId, 5, [queuedItem("a", "新")]))

    useChatStore.getState().setQueueSnapshot(sessionId, snapshot(sessionId, 3, [queuedItem("b", "旧")]))
    expect(useChatStore.getState().queues[sessionId]?.revision).toBe(5)
    expect(useChatStore.getState().queues[sessionId]?.items.map((item) => item.id)).toEqual(["a"])

    // revision 相等同样丢弃：重复广播不能把条目改回去。
    useChatStore.getState().setQueueSnapshot(sessionId, snapshot(sessionId, 5, []))
    expect(useChatStore.getState().queues[sessionId]?.items.map((item) => item.id)).toEqual(["a"])

    useChatStore.getState().setQueueSnapshot(sessionId, snapshot(sessionId, 6, []))
    expect(useChatStore.getState().queues[sessionId]?.revision).toBe(6)
    expect(useChatStore.getState().queues[sessionId]?.items).toEqual([])
  })

  it("会话身份不符的快照被丢弃", () => {
    const sessionId = "s-identity"
    useChatStore.getState().setQueueSnapshot(sessionId, snapshot(sessionId, 2))

    useChatStore
      .getState()
      .setQueueSnapshot(sessionId, snapshot("s-other", 9, [queuedItem("x", "别的会话")]))

    expect(useChatStore.getState().queues[sessionId]?.revision).toBe(2)
  })

  it("clearQueue 丢弃快照后可以重新接收服务端快照", () => {
    const sessionId = "s-clear"
    useChatStore.getState().setQueueSnapshot(sessionId, snapshot(sessionId, 4, [queuedItem("a", "等待")]))

    useChatStore.getState().clearQueue(sessionId)
    expect(useChatStore.getState().queues[sessionId]).toBeUndefined()

    useChatStore.getState().setQueueSnapshot(sessionId, snapshot(sessionId, 1))
    expect(useChatStore.getState().queues[sessionId]?.revision).toBe(1)
  })

  it("clearMessages 同时清掉该会话的队列切片", () => {
    const sessionId = "s-clear-messages"
    useChatStore.getState().setQueueSnapshot(sessionId, snapshot(sessionId, 1))

    useChatStore.getState().clearMessages(sessionId)
    expect(useChatStore.getState().queues[sessionId]).toBeUndefined()
  })
})
