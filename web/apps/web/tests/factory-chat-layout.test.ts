import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

import {
  FACTORY_CHAT_CONTENT_WIDTH,
  factoryChatClassNames,
} from "../src/components/layout/factory-chat-layout"

const draftLayoutSource = readFileSync(
  new URL("../src/layouts/AppDevDraftLayout.tsx", import.meta.url),
  "utf8",
)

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

  it("临时项目对话也使用共享宽度配置", () => {
    expect(draftLayoutSource).toContain("factoryChatClassNames(isMobile)")
    expect(draftLayoutSource).not.toContain("[&_.mx-auto.max-w-3xl]:max-w-6xl")
  })

  it("临时项目对话在自己的标题栏提供会话设置", () => {
    expect(draftLayoutSource).toContain(
      '<SessionSettingsMenu session={settingsSession} side="bottom" />',
    )
    expect(draftLayoutSource).toContain('settingsSession.viewer_role !== "viewer"')
  })
})
