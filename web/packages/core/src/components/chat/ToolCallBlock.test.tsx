import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { ToolCallBlock } from "./ToolCallBlock"

describe("ToolCallBlock", () => {
  it("renders ask-user card for awaiting_answer tool calls", () => {
    const html = renderToStaticMarkup(
      <ToolCallBlock
        toolCall={{
          id: "ask-1",
          name: "AskUserQuestion",
          arguments: '{"questions":[{"question":"订单编号是什么？","options":[{"label":"A-001","description":"订单 A"}]}]}',
          result:
            '{"questions":[{"question":"订单编号是什么？","options":[{"label":"A-001","description":"订单 A"}]}],"source_loop":{"loop_name":"agent:child","description":"检查订单"}}',
          status: "awaiting_answer",
        }}
        sessionId="session-1"
        sessionStatus="waiting_for_input"
        onAnswer={vi.fn()}
      />,
    )

    expect(html).toContain("订单编号是什么？")
    expect(html).toContain("请先选择一个选项")
    expect(html).toContain("等待你的回答")
  })
})
