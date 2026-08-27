import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import {
  ErrorMessageBlock,
  type ErrorChatMessage,
} from "../src/components/UserMessageBubble"
import { ChatSurface } from "../src/components/ChatSurface"

describe("ErrorMessageBlock", () => {
  it("keeps the SDK error layout aligned with the built-in Web", () => {
    const html = renderToStaticMarkup(
      <ErrorMessageBlock
        message={{ role: "error", content: "消息未被服务端接受" } as ErrorChatMessage}
      />,
    )

    expect(html).toContain("justify-start")
    expect(html).toContain("max-w-full")
    expect(html).toContain("overflow-wrap:anywhere")
    expect(html).not.toContain("justify-center")
  })
})

describe("ChatSurface error banner", () => {
  it("hides internal diagnostics on the SDK banner", () => {
    render(
      <ChatSurface
        connection="connected"
        errorMessage="ENOENT: /root/private/workspace/secret.txt"
        messages={[]}
        isStreaming={false}
        isStopping={false}
        inputText=""
        onInputChange={() => {}}
        onSend={async () => true}
        onStop={() => {}}
      />,
    )

    expect(screen.getByText("消息发送失败，请重试。")).toBeTruthy()
    expect(screen.queryByText(/\/root\/private/)).toBeNull()
  })
})
import { render, screen } from "@testing-library/react"
