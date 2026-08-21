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
    render(<AssistantTurnBlock messages={messages} sessionId="stream-reasoning" isStreaming />)

    const summary = screen.getByTestId("assistant-execution-summary")
    expect(summary.getAttribute("aria-expanded")).toBe("false")
    fireEvent.click(summary)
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
    render(<AssistantTurnBlock messages={completedMessages} sessionId="completed-reasoning" />)

    fireEvent.click(screen.getByTestId("assistant-execution-summary"))
    expect(screen.getByRole("button", { name: /3 字/ })).toBeTruthy()
    expect(screen.getByRole("button", { name: /5 字/ })).toBeTruthy()
  })
})

describe("AssistantTurnBlock 执行过程折叠", () => {
  const messages: ChatMessage[] = [
    {
      role: "assistant",
      content: "最终回复",
      reasoning: "执行过程",
      entry_id: "sdk-execution-1",
      status: "completed",
      duration_ms: 376_000,
      tool_calls: [
        {
          id: "sdk-tool-1",
          name: "Bash",
          arguments: "{}",
          status: "done",
        },
      ],
    },
  ]

  it("默认折叠并始终显示最终回复，点击后展示原有过程", () => {
    render(<AssistantTurnBlock messages={messages} sessionId="sdk-session" />)

    const summary = screen.getByTestId("assistant-execution-summary")
    expect(summary.textContent).toContain("执行完成 6分16秒")
    expect(summary.getAttribute("aria-expanded")).toBe("false")
    expect(screen.getByText("最终回复")).toBeTruthy()
    expect(screen.queryByRole("button", { name: /思考过程/ })).toBeNull()

    fireEvent.click(summary)
    expect(summary.getAttribute("aria-expanded")).toBe("true")
    expect(screen.getByRole("button", { name: /思考过程/ })).toBeTruthy()
    expect(screen.getByText("最终回复")).toBeTruthy()
  })

  it("流式过程中可展开也可真实收起", () => {
    render(
      <AssistantTurnBlock
        messages={[{ ...messages[0], entry_id: "sdk-running-1", status: "streaming" }]}
        sessionId="sdk-running-session"
        isStreaming
      />,
    )

    const summary = screen.getByTestId("assistant-execution-summary")
    expect(summary.textContent).toContain("执行中")
    fireEvent.click(summary)
    expect(summary.getAttribute("aria-expanded")).toBe("true")
    expect(screen.getByRole("button", { name: /思考过程/ })).toBeTruthy()
    fireEvent.click(summary)
    expect(summary.getAttribute("aria-expanded")).toBe("false")
    expect(screen.queryByRole("button", { name: /思考过程/ })).toBeNull()
    expect(screen.getByText("最终回复")).toBeTruthy()
  })

  it("流式工具失败后自动展开并显示失败摘要", () => {
    const pendingMessage: ChatMessage = {
      role: "assistant",
      content: "",
      entry_id: "sdk-failed-tool-1",
      status: "streaming",
      tool_calls: [
        {
          id: "sdk-failed-tool-call-1",
          name: "Bash",
          arguments: "{}",
          status: "pending",
        },
      ],
    }
    const { rerender } = render(
      <AssistantTurnBlock
        messages={[pendingMessage]}
        sessionId="sdk-failed-tool-session"
        isStreaming
      />,
    )

    expect(screen.getByTestId("assistant-execution-summary").getAttribute("aria-expanded")).toBe(
      "false",
    )

    rerender(
      <AssistantTurnBlock
        messages={[
          {
            ...pendingMessage,
            status: "completed",
            tool_calls: [{ ...pendingMessage.tool_calls![0], status: "error" }],
          },
        ]}
        sessionId="sdk-failed-tool-session"
      />,
    )

    const summary = screen.getByTestId("assistant-execution-summary")
    expect(summary.textContent).toContain("执行失败")
    expect(summary.getAttribute("aria-expanded")).toBe("true")
  })
})
