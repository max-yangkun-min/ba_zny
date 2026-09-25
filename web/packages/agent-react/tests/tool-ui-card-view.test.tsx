import { fireEvent, render as rtlRender, waitFor } from "@testing-library/react"
import { ChatTestProviders } from "./chat/test-harness"
import { BladeClient, type ChatMessage } from "@blade-hq/agent-client"
import { describe, expect, it, vi } from "vitest"
import { AssistantTurnBlock } from "../src/chat/AssistantTurnBlock"
import { ToolUiCardView } from "../src/components/ToolUiCardView"
import { BladeProvider } from "../src/context"

/** 组件经 Provider 读会话与环境：渲染时统一套上测试用的 Provider。 */
const render = (ui: Parameters<typeof rtlRender>[0]) => rtlRender(ui, { wrapper: ChatTestProviders })

function inlineCardMessage(overrides: {
  entryId: string
  toolCallId: string
  card: Record<string, unknown>
  content?: string
}): ChatMessage {
  return {
    role: "assistant",
    content: overrides.content ?? "",
    entry_id: overrides.entryId,
    status: "completed",
    blocks: [
      { type: "tool_ui", tool_call_id: overrides.toolCallId, content: overrides.card },
    ],
    tool_calls: [
      {
        id: overrides.toolCallId,
        name: "mcp__dashboard__show",
        arguments: "{}",
        status: "done",
      },
    ],
  }
}

describe("ToolUiCardView", () => {
  it("文件引用只在父页面发送鉴权，执行中的 HTML 拿不到令牌或父页面 origin", async () => {
    const fetchImpl = vi.fn(async () => new Response("<p>current file</p>"))
    const client = new BladeClient({ baseUrl: "https://blade.example", token: "test-token", fetchImpl })
    const { container } = render(
      <BladeProvider client={client}>
        <ToolUiCardView sessionId="s1" card={{ target: "preview", height: 240, sourcePath: "/root/output/报告.html" }} />
      </BladeProvider>,
    )
    await waitFor(() => expect(container.querySelector("iframe")).toBeTruthy())
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).not.toContain("test-token")
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer test-token")
    const iframe = container.querySelector("iframe")
    expect(iframe?.getAttribute("src")).toBeNull()
    expect(iframe?.getAttribute("srcdoc")).toContain("current file")
    expect(iframe?.getAttribute("srcdoc")).toContain("/api/sessions/s1/serve/%2Froot/output/%E6%8A%A5%E5%91%8A.html")
    expect(iframe?.getAttribute("srcdoc")).not.toContain("test-token")
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts")
  })
  it("同路径新卡片保持当前页面，用户点击刷新才读取最新内容", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response("<p>first version</p>"))
      .mockResolvedValueOnce(new Response("<p>updated version</p>"))
    const client = new BladeClient({ baseUrl: "https://blade.example", fetchImpl })
    const card = { target: "preview" as const, height: 240, sourcePath: "/root/report.html" }
    const view = (current: typeof card) => <BladeProvider client={client}>
      <ToolUiCardView sessionId="s1" card={current} />
    </BladeProvider>
    const { container, rerender, getByRole } = render(view(card))
    await waitFor(() => expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toContain("first version"))
    rerender(view(card))
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const originalFrame = container.querySelector("iframe")
    rerender(view({ ...card }))
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(container.querySelector("iframe")).toBe(originalFrame)
    expect(originalFrame?.getAttribute("srcdoc")).toContain("first version")
    fireEvent.click(getByRole("button", { name: "刷新" }))
    await waitFor(() => expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toContain("updated version"))
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it("resource-html 卡片经 srcDoc 渲染并注入 base 标签", () => {
    const { container } = render(
      <ToolUiCardView
        card={{ target: "inline", height: 240, resourceHTML: "<p>看板</p>", title: "销售看板" }}
      />,
    )
    const iframe = container.querySelector("iframe")
    expect(iframe).toBeTruthy()
    expect(iframe?.getAttribute("title")).toBe("销售看板")
    expect(iframe?.getAttribute("srcdoc")).toContain("<base href=")
    expect(iframe?.getAttribute("srcdoc")).toContain("<p>看板</p>")
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts")
    expect(iframe?.style.height).toBe("240px")
  })

  it("resource-uri 卡片经 src 渲染并放开 same-origin", () => {
    const { container } = render(
      <ToolUiCardView
        card={{ target: "inline", height: 320, resourceUri: "https://example.com/app" }}
      />,
    )
    const iframe = container.querySelector("iframe")
    expect(iframe?.getAttribute("src")).toBe("https://example.com/app")
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin")
  })

  it("archived 卡片只用留档 HTML，不回退 resourceUri 重放", () => {
    const { container } = render(
      <ToolUiCardView
        card={{
          target: "inline",
          height: 240,
          archived: true,
          resourceHTML: "<p>留档</p>",
          resourceUri: "ui://server/card",
        }}
      />,
    )
    const iframe = container.querySelector("iframe")
    expect(iframe?.getAttribute("srcdoc")).toContain("<p>留档</p>")
    expect(iframe?.getAttribute("src")).toBeNull()
  })
})

describe("AssistantTurnBlock MCP App 卡片", () => {
  const finalMessage: ChatMessage = {
    role: "assistant",
    content: "看板已生成",
    entry_id: "final-1",
    status: "completed",
  }

  it("完成态默认紧凑模式：inline 卡片渲染在执行过程与最终回复之间，preview 卡片不进消息流", () => {
    const { container } = render(
      <AssistantTurnBlock
        turnKey="turn-1"
        sessionId="session-1"
        messages={[
          inlineCardMessage({
            entryId: "m1",
            toolCallId: "c1",
            card: { target: "inline", height: 240, resourceHTML: "<p>inline</p>", title: "内联卡" },
          }),
          inlineCardMessage({
            entryId: "m2",
            toolCallId: "c2",
            card: { target: "preview", height: 240, resourceHTML: "<p>preview</p>", title: "侧栏卡" },
          }),
          finalMessage,
        ]}
      />,
    )

    const iframes = [...container.querySelectorAll("iframe")]
    expect(iframes.map((iframe) => iframe.getAttribute("title"))).toEqual(["内联卡"])

    const turnText = container.querySelector(".blade-chat-assistant-turn")
    const cardIndex = turnText?.innerHTML.indexOf("内联卡") ?? -1
    const finalIndex = turnText?.innerHTML.indexOf("看板已生成") ?? -1
    expect(cardIndex).toBeGreaterThanOrEqual(0)
    expect(finalIndex).toBeGreaterThan(cardIndex)
  })

  it("展开执行过程时 inline 卡片随所属消息渲染", () => {
    const { container } = render(
      <AssistantTurnBlock
        turnKey="turn-2"
        sessionId="session-2"
        messages={[
          inlineCardMessage({
            entryId: "m1",
            toolCallId: "c1",
            card: { target: "inline", height: 240, resourceHTML: "<p>inline</p>", title: "内联卡" },
          }),
          finalMessage,
        ]}
        isStreaming
      />,
    )
    // 流式中默认 detail；完成后点击摘要也会切到 detail
    expect(container.querySelector('iframe[title="内联卡"]')).toBeTruthy()
  })

  it("畸形卡片（缺 height）守卫不通过，不渲染", () => {
    const { container } = render(
      <AssistantTurnBlock
        turnKey="turn-3"
        sessionId="session-3"
        messages={[
          inlineCardMessage({
            entryId: "m1",
            toolCallId: "c1",
            card: { target: "inline", resourceHTML: "<p>inline</p>" },
          }),
          finalMessage,
        ]}
      />,
    )
    expect(container.querySelector("iframe")).toBeNull()
  })

  it("无执行过程分支也渲染 inline 卡片", () => {
    const { container } = render(
      <AssistantTurnBlock
        turnKey="turn-4"
        sessionId="session-4"
        messages={[{
          role: "assistant",
          content: "",
          entry_id: "m1",
          status: "completed",
          blocks: [
            {
              type: "tool_ui",
              tool_call_id: "c1",
              content: { target: "inline", height: 200, resourceHTML: "<p>独立卡</p>", title: "独立卡" },
            },
          ],
        }]}
      />,
    )
    expect(container.querySelector('iframe[title="独立卡"]')).toBeTruthy()
  })
})
