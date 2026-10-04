import { describe, expect, it } from "vitest"

import {
  FACTORY_CHAT_CONTENT_WIDTH,
  factoryChatClassNames,
} from "../src/components/layout/factory-chat-layout"


describe("软件工厂聊天布局", () => {
  it("消息内容和输入框共享同一最大宽度", () => {
    const classNames = factoryChatClassNames(false)

    expect(classNames.messageListContent).toContain(FACTORY_CHAT_CONTENT_WIDTH)
    expect(classNames.chatInputInner).toContain(FACTORY_CHAT_CONTENT_WIDTH)
    expect(classNames.chatInputRoot).toContain("px-10!")
  })

  it("移动端保留紧凑布局并使用同一宽度上限", () => {
    const classNames = factoryChatClassNames(true)

    expect(classNames.root).toContain("factory-chat-compact")
    expect(classNames.messageListViewport).toContain("px-2!")
    expect(classNames.chatInputRoot).toContain("px-2!")
    expect(classNames.chatInputRoot).toContain("safe-area-inset-bottom")
    expect(classNames.messageListContent).toContain(FACTORY_CHAT_CONTENT_WIDTH)
    expect(classNames.chatInputInner).toContain(FACTORY_CHAT_CONTENT_WIDTH)
  })
})
