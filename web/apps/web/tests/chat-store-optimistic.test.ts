import { afterEach, describe, expect, it } from "vitest"

import { useChatStore } from "../src/agent/stores/chat-store"

const SESSION_ID = "queued-cancel-session"

afterEach(() => {
  useChatStore.getState().clearMessages(SESSION_ID)
})

describe("removeOptimisticUserMessages", () => {
  it("removes every local user turn cancelled at session level", () => {
    const store = useChatStore.getState()
    store.addUserMessage(SESSION_ID, "first")
    store.addUserMessage(SESSION_ID, "cancelled")

    store.removeOptimisticUserMessages(SESSION_ID)

    const turns = useChatStore.getState().turns[SESSION_ID]
    expect(turns).toHaveLength(0)
  })

  it("removes only the optimistic turn tied to a cancelled request", () => {
    const store = useChatStore.getState()
    store.addUserMessage(SESSION_ID, "cancelled", "request-old")
    store.addUserMessage(SESSION_ID, "replacement", "request-new")

    store.removeOptimisticUserMessages(SESSION_ID, ["request-old"])

    const turns = useChatStore.getState().turns[SESSION_ID]
    expect(turns).toHaveLength(1)
    expect(turns[0]?.turn_id).toBe("local-user-request-new")
  })
})
