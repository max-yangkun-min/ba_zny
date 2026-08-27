import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { ErrorMessageBlock, type ErrorChatMessage } from "./UserMessageBubble"

describe("ErrorMessageBlock", () => {
  it("renders send errors left-aligned without reserving a centered column", () => {
    const html = renderToStaticMarkup(
      <ErrorMessageBlock
        message={{ role: "error", content: "消息未被服务端接受" } as ErrorChatMessage}
      />,
    )

    expect(html).toContain("justify-start")
    expect(html).toContain("max-w-full")
    expect(html).toContain("overflow-wrap:anywhere")
    expect(html).not.toContain("justify-center")
    expect(html).not.toContain("max-w-[85%]")
  })
})
