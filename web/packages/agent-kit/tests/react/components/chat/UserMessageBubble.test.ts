import { describe, expect, it } from "vitest"
import { USER_MESSAGE_MARKDOWN_CLASS } from "../../../../src/react/components/chat/UserMessageBubble"

describe("UserMessageBubble", () => {
  it("renders markdown paragraphs with preserved soft line breaks", () => {
    expect(USER_MESSAGE_MARKDOWN_CLASS).toContain("[&_p]:whitespace-pre-wrap")
    expect(USER_MESSAGE_MARKDOWN_CLASS).toContain("[&_li>p]:whitespace-pre-wrap")
  })
})
