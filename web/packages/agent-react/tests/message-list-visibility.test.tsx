import { render, screen } from "@testing-library/react"
import type { ChatMessage } from "@blade-hq/agent-client"
import { describe, expect, it } from "vitest"
import { MessageList } from "../src/components/MessageList"

describe("SDK MessageList 常规模式可见性", () => {
  it("隐藏上下文注入但保留正常回答", () => {
    const messages: ChatMessage[] = [
      {
        role: "assistant",
        content: "",
        entry_id: "context-1",
        kind: "context",
        status: "completed",
        context: {
          context_kind: "agent-instructions",
          context_key: "baseline",
          context_name: "agent-instructions",
          context_order: 100,
          context_action: "published",
          context_revision: "sha256:1",
          display_title: "项目说明",
          display_summary: "这些说明只供智能体理解项目要求。",
          sources: [],
        },
      },
      {
        role: "assistant",
        content: "正常回答正文",
        entry_id: "assistant-1",
        status: "completed",
      },
    ]

    render(<MessageList messages={messages} isStreaming={false} sessionId="session-1" />)

    expect(screen.getByText("正常回答正文")).toBeTruthy()
    expect(screen.queryByText("项目说明")).toBeNull()
    expect(screen.queryByText("这些说明只供智能体理解项目要求。")).toBeNull()
  })
})
