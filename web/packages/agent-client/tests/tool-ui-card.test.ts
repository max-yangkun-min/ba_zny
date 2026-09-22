import { describe, expect, it } from "vitest"
import type { ChatMessage } from "../src/schemas/message"
import {
  buildToolUiCardKey,
  collectInlineToolUiCards,
  collectPreviewToolUiCards,
  isAppDevToolUiCard,
  isInternalStatusToolUiCard,
  isToolUiCard,
  resolveToolUiCardContent,
  type ToolUiCard,
} from "../src/shared/tool-ui-card"

const htmlCard: ToolUiCard = {
  target: "inline",
  height: 240,
  resourceHTML: "<main>card</main>",
  title: "数据看板",
}

const uriCard: ToolUiCard = {
  target: "preview",
  height: 480,
  resourceUri: "ui://server/card",
}

const mcpApp = {
  sourceId: "saved-source",
  resourceUri: "ui://demo/card.html",
  mimeType: "text/html;profile=mcp-app",
  resourceMeta: { ui: { csp: { connectDomains: [] } } },
  toolInput: { rows: [1, 2] },
  toolResult: { content: [] },
}

describe("isToolUiCard", () => {
  it("接受合法的 html / uri 卡片", () => {
    expect(isToolUiCard(htmlCard)).toBe(true)
    expect(isToolUiCard(uriCard)).toBe(true)
    expect(isToolUiCard({ ...uriCard, resourceUri: undefined, resourceURI: "ui://x/y" })).toBe(true)
  })

  it("拒绝缺 target / height / 内容的卡片", () => {
    expect(isToolUiCard({ resourceHTML: "<p>x</p>", height: 240 })).toBe(false)
    expect(isToolUiCard({ target: "inline", resourceHTML: "<p>x</p>" })).toBe(false)
    expect(isToolUiCard({ target: "inline", height: 240 })).toBe(false)
    expect(isToolUiCard({ target: "sidebar", height: 240, resourceHTML: "<p>x</p>" })).toBe(false)
    expect(isToolUiCard(null)).toBe(false)
    expect(isToolUiCard("tool_ui")).toBe(false)
  })

  it("archived 卡片必须有留档 HTML", () => {
    expect(isToolUiCard({ ...uriCard, archived: true })).toBe(false)
    expect(isToolUiCard({ ...htmlCard, archived: true })).toBe(true)
  })

  it("mcpApp 来源身份残缺时整张卡片判无效（一致降级）", () => {
    expect(isToolUiCard({ ...htmlCard, mcpApp })).toBe(true)
    expect(isToolUiCard({ ...htmlCard, mcpApp: { sourceId: "x" } })).toBe(false)
    expect(isToolUiCard({ ...htmlCard, mcpApp: "saved-source" })).toBe(false)
  })
})

describe("resolveToolUiCardContent", () => {
  it("preview 文件引用无需 HTML 正文，inline 与 archived 仍要求快照", () => {
    const card: ToolUiCard = { target: "preview", height: 240, sourcePath: "/work/report.html" }
    expect(isToolUiCard(card)).toBe(true)
    expect(resolveToolUiCardContent(card)).toEqual({ type: "resource-file", content: card.sourcePath })
    expect(isToolUiCard({ ...card, target: "inline" })).toBe(false)
    expect(isToolUiCard({ ...card, archived: true })).toBe(false)
  })
  it("优先 resourceHTML", () => {
    expect(resolveToolUiCardContent({ ...htmlCard, resourceUri: "ui://server/card" })).toEqual({
      type: "resource-html",
      content: "<main>card</main>",
    })
  })

  it("live uri 卡片解析 resourceUri / resourceURI", () => {
    expect(resolveToolUiCardContent(uriCard)).toEqual({
      type: "resource-uri",
      content: "ui://server/card",
    })
    expect(
      resolveToolUiCardContent({ target: "preview", height: 240, resourceURI: "ui://a/b" }),
    ).toEqual({ type: "resource-uri", content: "ui://a/b" })
  })

  it("archived 卡片绝不回退 resourceUri（刷新不重放 MCP 读取）", () => {
    expect(resolveToolUiCardContent({ ...uriCard, archived: true } as ToolUiCard)).toBeNull()
    expect(resolveToolUiCardContent({ ...htmlCard, archived: true })).toEqual({
      type: "resource-html",
      content: "<main>card</main>",
    })
  })
})

describe("buildToolUiCardKey", () => {
  it("deduplicates file-backed HTML across tool calls without merging other files", () => {
    expect(buildToolUiCardKey("call-1", "resource-html", "v1", "/work/report.html")).toBe(
      buildToolUiCardKey("call-2", "resource-html", "v2", "/work/report.html"),
    )
    expect(buildToolUiCardKey("call-1", "resource-html", "v1", "/other/report.html")).not.toBe(
      buildToolUiCardKey("call-1", "resource-html", "v1", "/work/report.html"),
    )
  })
  it("uri 卡片按内容去重，html 卡片按 toolCallId 去重", () => {
    expect(buildToolUiCardKey("call-1", "resource-uri", "ui://server/card")).toBe(
      "tool-preview-uri:ui://server/card",
    )
    expect(buildToolUiCardKey("call-2", "resource-uri", "ui://server/card")).toBe(
      "tool-preview-uri:ui://server/card",
    )
    expect(buildToolUiCardKey("call-1", "resource-html", "<main>a</main>")).toBe(
      "tool-preview:call-1",
    )
    expect(buildToolUiCardKey("call-1", "resource-html", "<main>b</main>")).toBe(
      "tool-preview:call-1",
    )
  })
})

describe("isInternalStatusToolUiCard / isAppDevToolUiCard", () => {
  it("内部「阶段进度」卡片不对用户展示", () => {
    expect(isInternalStatusToolUiCard({ title: "阶段进度" })).toBe(true)
    expect(isInternalStatusToolUiCard({ title: " 阶段进度 " })).toBe(true)
    expect(isInternalStatusToolUiCard({ title: "数据看板" })).toBe(false)
    expect(isInternalStatusToolUiCard(null)).toBe(false)
  })

  it("app-dev 应用预览：preview + 纯 uri + app-dev 会话", () => {
    expect(isAppDevToolUiCard(uriCard, true)).toBe(true)
    expect(isAppDevToolUiCard(uriCard, false)).toBe(false)
    expect(isAppDevToolUiCard({ ...htmlCard, target: "preview" }, true)).toBe(false)
    expect(isAppDevToolUiCard({ ...uriCard, target: "inline" }, true)).toBe(false)
  })
})

function messageWithToolUi(content: unknown, toolCallId = "call-1"): ChatMessage {
  return {
    role: "assistant",
    content: "",
    entry_id: `entry-${toolCallId}`,
    blocks: [{ type: "tool_ui", tool_call_id: toolCallId, content }],
    tool_calls: [{ id: toolCallId, name: "MCP", arguments: "{}", status: "done" }],
  }
}

describe("collectInlineToolUiCards / collectPreviewToolUiCards", () => {
  it("按 target 分流：inline 进消息流，preview 进侧栏", () => {
    const messages = [messageWithToolUi(htmlCard, "call-inline"), messageWithToolUi(uriCard, "call-preview")]
    const inline = collectInlineToolUiCards(messages)
    const preview = collectPreviewToolUiCards(messages)
    expect(inline.map((entry) => entry.toolCallId)).toEqual(["call-inline"])
    expect(preview.map((entry) => entry.toolCall.id)).toEqual(["call-preview"])
    expect(inline[0]?.card).toEqual(htmlCard)
    expect(preview[0]?.card).toEqual(uriCard)
  })

  it("畸形卡片两处都不出现（同一事件序列同一可见性）", () => {
    const messages = [
      messageWithToolUi({ target: "inline", resourceHTML: "<p>x</p>" }, "call-no-height"),
      messageWithToolUi({ target: "preview", height: 240 }, "call-no-content"),
    ]
    expect(collectInlineToolUiCards(messages)).toEqual([])
    expect(collectPreviewToolUiCards(messages)).toEqual([])
  })

  it("preview 卡片找不到所属 toolCall 时不收集", () => {
    const message = messageWithToolUi(uriCard, "call-preview")
    message.tool_calls = []
    expect(collectPreviewToolUiCards(message ? [message] : [])).toEqual([])
  })
})
