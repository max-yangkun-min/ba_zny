import { describe, expect, it } from "vitest"
import { shouldAppendPendingAssistantTurn } from "../../../../src/react/components/chat/MessageList"

describe("MessageList", () => {
  it("shows a generating placeholder immediately after the user sends a message", () => {
    expect(
      shouldAppendPendingAssistantTurn(true, {
        role: "user",
        content: "帮我创建一个项目",
        status: "streaming",
      }),
    ).toBe(true)
  })

  it("does not append a second placeholder after the assistant turn arrives", () => {
    expect(
      shouldAppendPendingAssistantTurn(true, {
        role: "assistant",
        content: "",
        status: "streaming",
      }),
    ).toBe(false)
  })
})
