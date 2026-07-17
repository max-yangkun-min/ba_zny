import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import {
  AssistantTurnBlock,
  defaultTurnDisplayMode,
  resolveTurnDisplayMode,
} from "../../../../src/react/components/chat/AssistantTurnBlock"

it("renders the generating banner for an empty streaming placeholder", () => {
  const html = renderToStaticMarkup(
    <AssistantTurnBlock
      turnKey="pending-assistant"
      sessionId="session-1"
      messages={[{ role: "assistant", content: "", status: "streaming" }]}
      isStreaming
      isLastTurn
    />,
  )

  expect(html).toContain("正在生成...")
})

describe("defaultTurnDisplayMode", () => {
  it("defaults to compact when nothing needs attention", () => {
    expect(
      defaultTurnDisplayMode({ forceExpanded: false, hasActionableToolCall: false }),
    ).toBe("compact")
  })

  it("expands to detail when a tool call needs attention (error/cancelled/awaiting)", () => {
    expect(
      defaultTurnDisplayMode({ forceExpanded: false, hasActionableToolCall: true }),
    ).toBe("detail")
  })

  it("always expands when forceExpanded", () => {
    expect(
      defaultTurnDisplayMode({ forceExpanded: true, hasActionableToolCall: false }),
    ).toBe("detail")
  })
})

describe("resolveTurnDisplayMode", () => {
  it("forces detail while streaming", () => {
    expect(resolveTurnDisplayMode({ isStreaming: true, displayMode: "compact" })).toBe("detail")
  })

  // 回归：工具调用被用户打断后会变成 cancelled（hasActionableToolCall=true），
  // 此前 effectiveMode 会被强制锁回 detail，导致「精简/详细」切换点了没反应。
  // 现在用户显式选择 compact 后，非流式状态必须如实返回 compact。
  it("respects an explicit compact choice even after an interruption", () => {
    expect(resolveTurnDisplayMode({ isStreaming: false, displayMode: "compact" })).toBe("compact")
  })

  it("respects an explicit detail choice", () => {
    expect(resolveTurnDisplayMode({ isStreaming: false, displayMode: "detail" })).toBe("detail")
  })
})
