import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { DeveloperMessageList } from "../src/agent/components/chat/DeveloperMessageList"

describe("开发者视图的往前翻页反馈", () => {
  const base = {
    sessionId: "s1",
    turns: [],
    isViewer: false,
    isLoadingHistory: false,
  }

  it("正在取更早记录时顶部显示进度", () => {
    const html = renderToStaticMarkup(<DeveloperMessageList {...base} isLoadingOlder />)
    expect(html).toContain("正在加载更早的记录")
  })

  it("不在取时顶部不占位", () => {
    const html = renderToStaticMarkup(<DeveloperMessageList {...base} isLoadingOlder={false} />)
    expect(html).not.toContain("正在加载更早的记录")
  })
})
