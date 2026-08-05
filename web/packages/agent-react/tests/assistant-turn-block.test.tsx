import { fireEvent, render, screen } from "@testing-library/react"
import type { ChatMessage } from "@blade-hq/agent-client"
import { describe, expect, it } from "vitest"
import { AssistantTurnBlock } from "../src/components/AssistantTurnBlock"

function reasoningMessage(
  entryId: string,
  reasoning: string,
  status: ChatMessage["status"],
): ChatMessage {
  return {
    role: "assistant",
    content: "",
    entry_id: entryId,
    reasoning,
    status,
  }
}

describe("AssistantTurnBlock 流式思考", () => {
  const messages = [
    reasoningMessage("assistant-1", "旧思考", "completed"),
    reasoningMessage("assistant-2", "最后的思考", "streaming"),
  ]

  it("流式中只展示最新思考及其字数", () => {
    render(<AssistantTurnBlock messages={messages} isStreaming />)

    expect(screen.queryByRole("button", { name: /3 字/ })).toBeNull()
    const latestThinking = screen.getByRole("button", { name: /正在思考.*5 字/ })
    fireEvent.click(latestThinking)
    expect(screen.getByText("最后的思考")).toBeTruthy()
  })

  it("流式结束后仍展示全部思考", () => {
    const completedMessages = messages.map((message) => ({
      ...message,
      status: "completed" as const,
    }))
    render(<AssistantTurnBlock messages={completedMessages} />)

    expect(screen.getByRole("button", { name: /3 字/ })).toBeTruthy()
    expect(screen.getByRole("button", { name: /5 字/ })).toBeTruthy()
  })
})
