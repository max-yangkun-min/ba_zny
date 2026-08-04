import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { MessageList } from "../src/agent/components/chat/MessageList"

function render(isLoadingHistory: boolean) {
  return renderToStaticMarkup(
    <MessageList
      sessionId="history-loading-render"
      messages={[]}
      isLoadingHistory={isLoadingHistory}
    />,
  )
}

describe("MessageList 的历史加载态", () => {
  it("历史还没到时展示加载提示，而不是空对话", () => {
    const html = render(true)

    expect(html).toContain("正在加载对话记录")
    expect(html).not.toContain("开始对话")
  })

  it("确实没有历史时展示空对话引导", () => {
    const html = render(false)

    expect(html).toContain("开始对话")
    expect(html).not.toContain("正在加载对话记录")
  })
})
