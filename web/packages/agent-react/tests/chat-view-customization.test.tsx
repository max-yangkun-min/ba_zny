import { render, waitFor } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { BladeProvider } from "../src/context"
import { ChatView } from "../src/components/ChatView"
import { makeFakeClient, makeTurn } from "./helpers"

const turns = [
  makeTurn({ role: "user", blocks: [{ type: "text", content: "帮我写个季度报表" }] }),
  makeTurn({ role: "assistant", blocks: [{ type: "text", content: "好的，报表已经生成完毕。" }] }),
]

function renderChat(props: Parameters<typeof ChatView>[0], client = makeFakeClient({ turns })) {
  return render(
    <BladeProvider client={client}>
      <ChatView sessionId="s1" {...props} />
    </BladeProvider>,
  )
}

// 接入方覆盖 SDK 样式只有两条路：classNames 传类，或者对自己的类名写普通 CSS。
// 这里钉住前者的落点，以及 twMerge 带来的"后传的类胜出"。
describe("ChatView 样式定制", () => {
  it("classNames 的键落在对应的语义锚点上", async () => {
    const { container } = renderChat({
      classNames: {
        root: "my-root",
        messageList: "my-list",
        messagesScroll: "my-scroll",
        messagesContent: "my-content",
        userMessage: "my-user-row",
        userBubble: "my-bubble",
        assistantTurn: "my-turn",
        assistantText: "my-text",
        chatInput: "my-input",
        inputInner: "my-inner",
        textarea: "my-textarea",
        inputToolbar: "my-toolbar",
      },
    })

    await waitFor(() => expect(container.textContent).toContain("报表已经生成完毕"))
    const anchors = [
      [".blade-chat.my-root", 1],
      [".blade-chat-messages.my-list", 1],
      [".blade-chat-messages-scroll.my-scroll", 1],
      [".blade-chat-messages-content.my-content", 1],
      [".blade-chat-user-row.my-user-row", 1],
      [".blade-chat-user-bubble.my-bubble", 1],
      [".blade-chat-assistant-turn.my-turn", 1],
      [".blade-chat-assistant-text.my-text", 1],
      [".blade-chat-input.my-input", 1],
      [".blade-chat-input-inner.my-inner", 1],
      [".blade-chat-textarea.my-textarea", 1],
      [".blade-chat-input-toolbar.my-toolbar", 1],
    ] as const
    for (const [selector, count] of anchors) {
      expect(container.querySelectorAll(selector), selector).toHaveLength(count)
    }
  })

  it("空状态的类落在 .blade-chat-empty 上", () => {
    const { container } = renderChat(
      { classNames: { empty: "my-empty" } },
      makeFakeClient({ turns: [] }),
    )
    expect(container.querySelectorAll(".blade-chat-empty.my-empty")).toHaveLength(1)
  })

  it("主区块同时带同名 part，Shadow DOM 外的 ::part 才有东西可指", async () => {
    const { container } = renderChat({})
    await waitFor(() => expect(container.textContent).toContain("报表已经生成完毕"))

    const parts = [
      [".blade-chat", "root", 1],
      [".blade-chat-messages", "messages", 1],
      [".blade-chat-user-row", "user-row", 1],
      [".blade-chat-user-bubble", "user-bubble", 1],
      [".blade-chat-assistant-text", "assistant-text", 1],
      [".blade-chat-input", "input", 1],
      [".blade-chat-input-inner", "input-inner", 1],
      [".blade-chat-textarea", "textarea", 1],
      [".blade-chat-input-toolbar", "input-toolbar", 1],
    ] as const
    for (const [selector, part, count] of parts) {
      expect(container.querySelectorAll(`${selector}[part="${part}"]`), part).toHaveLength(count)
    }
  })

  it("传入的类覆盖 SDK 自己的同类工具类", () => {
    const { container } = renderChat({ classNames: { chatInput: "p-0" } })
    const input = container.querySelector(".blade-chat-input")
    expect(input?.className).toContain("p-0")
    expect(input?.className).not.toContain("py-3")
  })

  it("渲染器接管对应区块，返回 null 时回落到默认渲染", async () => {
    const { container, queryByTestId } = renderChat({
      renderers: {
        userMessage: () => <div data-testid="custom-user" />,
        assistantText: () => null,
      },
    })

    await waitFor(() => expect(container.textContent).toContain("报表已经生成完毕"))
    expect(queryByTestId("custom-user")).not.toBeNull()
    expect(container.querySelector(".blade-chat-user-bubble")).toBeNull()
    // assistantText 返回 null：正文仍由 SDK 渲染
    expect(container.querySelector(".blade-chat-assistant-text")).not.toBeNull()
    expect(container.textContent).toContain("好的，报表已经生成完毕。")
  })
})
