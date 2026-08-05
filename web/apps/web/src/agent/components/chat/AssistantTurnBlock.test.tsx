// @vitest-environment jsdom

import { act } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import type { ChatMessage } from "../../schemas/message"
import { useChatStore } from "../../stores/chat-store"
import { AgentLoopBlock } from "./AgentLoopBlock"
import { AssistantTurnBlock } from "./AssistantTurnBlock"

vi.hoisted(() => {
  const values = new Map<string, string>()
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
      clear: () => values.clear(),
    },
  })
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (media: string) => ({
      matches: false,
      media,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  })
})

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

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
    const html = renderToStaticMarkup(
      <AssistantTurnBlock
        turnKey="turn-1"
        sessionId="session-1"
        messages={messages}
        isStreaming
      />,
    )

    expect(html).not.toContain("3 字")
    expect(html).toContain("5 字")
    expect(html).toContain("正在思考")
  })

  it("流式结束后详细模式仍展示全部思考", () => {
    const completedMessages = messages.map((message) => ({
      ...message,
      status: "completed" as const,
    }))
    const html = renderToStaticMarkup(
      <AssistantTurnBlock
        turnKey="turn-1"
        sessionId="session-1"
        messages={completedMessages}
        forceExpanded
      />,
    )

    expect(html).toContain("3 字")
    expect(html).toContain("5 字")
  })

  it("展开的流式子智能体也只展示最新思考", () => {
    const sessionId = "child-reasoning-session"
    act(() => {
      useChatStore.setState({
        messages: {
          [sessionId]: [
            { ...messages[0], loop_name: "child-loop" },
            { ...messages[1], loop_name: "child-loop" },
          ],
        },
        agentLoops: {
          [sessionId]: {
            "child-loop": {
              toolCallId: "agent-1",
              description: "分析数据",
              status: "running",
            },
          },
        },
      })
    })
    const container = document.createElement("div")
    const root = createRoot(container)

    try {
      act(() => {
        root.render(
          <AgentLoopBlock
            sessionId={sessionId}
            toolCall={{
              id: "agent-1",
              name: "Agent",
              arguments: JSON.stringify({ description: "分析数据" }),
              status: "pending",
            }}
          />,
        )
      })
      const expandButton = container.querySelector<HTMLButtonElement>(
        "button[aria-expanded='false']",
      )
      expect(expandButton).not.toBeNull()
      act(() => expandButton?.click())

      expect(container.textContent).not.toContain("3 字")
      expect(container.textContent).toContain("5 字")
    } finally {
      act(() => root.unmount())
      useChatStore.setState({ messages: {}, agentLoops: {} })
    }
  })
})
