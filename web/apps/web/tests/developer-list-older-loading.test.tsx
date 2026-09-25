import { readFileSync } from "node:fs"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { DeveloperMessageList } from "../src/agent/components/chat/DeveloperMessageList"

describe("开发者视图的往前翻页反馈", () => {
  // `loadOlderHistory` 只把 store 里的标志置位，本身不触发任何渲染。顶部没有
  // 反馈时用户看到的是"滚到顶了但列表不动"，像是卡住。store 里
  // `historyLoadingOlder` 一直在维护，前端却一处都没消费。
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

  it("聊天面板真的把会话里的状态接了过去", () => {
    // 只测组件的话，聊天面板漏传就完全看不出来——而这正是这次的缺陷：
    // `historyLoadingOlder` 读出来就没人用。开发者视图由 agent-react 的 ChatPanel 挂载。
    const source = readFileSync(
      new URL("../../../packages/agent-react/src/chat/ChatPanel.tsx", import.meta.url),
      "utf8",
    )
    expect(source).toContain("isLoadingOlder={historyLoadingOlder}")
  })
})
