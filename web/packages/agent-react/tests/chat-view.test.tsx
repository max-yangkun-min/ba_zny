import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { AgentSession } from "@blade-hq/agent-client"
import { ChatView } from "../src/components/ChatView"
import { ToolCallBlock } from "../src/components/ToolCallBlock"
import { makeFakeClient, makeTurn, renderWithClient } from "./helpers"

describe("ChatView", () => {
  it("未登录时渲染登录引导卡片", () => {
    const client = makeFakeClient({ hasToken: false })
    renderWithClient(<ChatView sessionId="s1" />, client)

    expect(screen.getByText("需要登录后使用")).toBeTruthy()
    expect(screen.getByRole("button", { name: "登录" })).toBeTruthy()
  })

  it("已登录时渲染静态会话的消息列表", async () => {
    const turns = [
      makeTurn({
        role: "user",
        blocks: [{ type: "text", content: "帮我写个季度报表" }],
      }),
      makeTurn({
        role: "assistant",
        blocks: [{ type: "text", content: "好的，报表已经生成完毕。" }],
      }),
    ]
    const client = makeFakeClient({ turns })
    renderWithClient(<ChatView sessionId="s1" />, client)

    await waitFor(() => {
      expect(screen.getByText("帮我写个季度报表")).toBeTruthy()
      expect(screen.getByText(/报表已经生成完毕/)).toBeTruthy()
    })
    // 有消息时不出现空状态
    expect(screen.queryByText("开始对话")).toBeNull()
  })

  it("无消息时渲染空状态", async () => {
    const client = makeFakeClient({ turns: [] })
    renderWithClient(<ChatView sessionId="s1" />, client)

    await waitFor(() => {
      expect(screen.getByText("开始对话")).toBeTruthy()
    })
  })
})

describe("AskUserQuestion", () => {
  it("工具仍在等待回答时不受陈旧会话状态影响", () => {
    const onAnswer = vi.fn()
    render(
      <ToolCallBlock
        toolCall={{
          id: "ask-1",
          name: "AskUserQuestion",
          arguments: JSON.stringify({
            questions: [
              {
                question: "继续使用 Docker 吗？",
                options: [
                  { label: "继续", description: "保持当前部署方式" },
                  { label: "改用 Podman", description: "切换容器运行时" },
                ],
              },
            ],
          }),
          status: "awaiting_answer",
        }}
        answered
        sessionStatus="completed"
        onAnswer={onAnswer}
      />,
    )

    fireEvent.click(screen.getByRole("button", { name: /继续\s+保持当前部署方式/ }))
    fireEvent.click(screen.getByRole("button", { name: "确认" }))

    expect(onAnswer).toHaveBeenCalledWith(
      expect.stringContaining("继续"),
      "ask-1",
      { selections: { 0: [0] }, custom: {} },
    )
  })
})

describe("ChatView 页面协作（React）", () => {
  it("commands prop 会注册到 session.onCommand（消费端未被砍）", async () => {
    const spy = vi.spyOn(AgentSession.prototype, "onCommand")
    const client = makeFakeClient({ turns: [] })
    const handler = vi.fn()
    renderWithClient(
      <ChatView sessionId="s1" commands={{ "map.highlight": handler }} />,
      client,
    )
    await waitFor(() => {
      expect(spy).toHaveBeenCalledWith("map.highlight", expect.any(Function))
    })
    spy.mockRestore()
  })

  it("onSessionReady 交回实例，attach() 注入输入框（页面 → 智能体）", async () => {
    let session: AgentSession | null = null
    const client = makeFakeClient({ turns: [] })
    renderWithClient(
      <ChatView sessionId="s1" onSessionReady={(s) => { session = s }} />,
      client,
    )
    await waitFor(() => expect(session).not.toBeNull())
    act(() => {
      ;(session as AgentSession).attach("选中点位", { lng: 116.4, lat: 39.9 })
    })
    const textarea = screen.getByLabelText("聊天输入") as HTMLTextAreaElement
    await waitFor(() => expect(textarea.value).toContain("选中点位"))
  })
})
