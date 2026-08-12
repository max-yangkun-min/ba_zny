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

  it("渲染历史投影中的结构化会话小结和成果", async () => {
    const downloadFile = vi.fn(async () => undefined)
    const assistantId = "assistant-with-followup"
    const turns = [
      makeTurn({ role: "user", blocks: [{ type: "text", content: "生成报告" }] }),
      makeTurn({
        id: assistantId,
        turn_id: assistantId,
        role: "assistant",
        blocks: [{ type: "text", content: "报告已生成。" }],
        post_chat_followup: {
          assistant_entry_id: assistantId,
          recaption: "已整理季度数据并生成报告。",
          suggestions: ["继续生成演示稿"],
          final_artifacts: [
            { kind: "file", target: "reports/季度经营分析报告.xlsx", label: "季度经营分析报告" },
            { kind: "link", target: "https://example.com/dashboard", label: "经营看板" },
          ],
        },
      }),
    ]
    const client = makeFakeClient({ turns, downloadFile })
    renderWithClient(<ChatView sessionId="s1" />, client)

    await waitFor(() => expect(screen.getByText("已整理季度数据并生成报告。")).toBeTruthy())
    fireEvent.click(screen.getByRole("button", { name: "下载 季度经营分析报告" }))
    expect(downloadFile).toHaveBeenCalledWith(
      "s1",
      "reports/季度经营分析报告.xlsx",
      "季度经营分析报告.xlsx",
    )
    expect(screen.getByRole("link", { name: /经营看板/ }).getAttribute("href")).toBe(
      "https://example.com/dashboard",
    )

    fireEvent.click(screen.getByRole("button", { name: /继续生成演示稿/ }))
    expect((screen.getByLabelText("聊天输入") as HTMLTextAreaElement).value).toBe("继续生成演示稿")
  })

  it("新用户消息到达后隐藏上一轮会话小结", async () => {
    const assistantId = "assistant-old-followup"
    const turns = [
      makeTurn({
        id: assistantId,
        turn_id: assistantId,
        role: "assistant",
        blocks: [{ type: "text", content: "上一轮完成" }],
        post_chat_followup: {
          assistant_entry_id: assistantId,
          recaption: "不应继续显示的小结",
          suggestions: [],
          final_artifacts: [],
        },
      }),
      makeTurn({ role: "user", blocks: [{ type: "text", content: "开始下一轮" }] }),
    ]
    renderWithClient(<ChatView sessionId="s1" />, makeFakeClient({ turns }))

    await waitFor(() => expect(screen.getByText("开始下一轮")).toBeTruthy())
    expect(screen.queryByText("不应继续显示的小结")).toBeNull()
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

  // 会话在等下一个问题的答案时，历史里已答过的旧提问不能跟着变回可作答。
  it("已完成的提问在会话等待输入时保持只读", () => {
    const onAnswer = vi.fn()
    render(
      <ToolCallBlock
        toolCall={{
          id: "ask-2",
          name: "AskUserQuestion",
          arguments: JSON.stringify({
            questions: [
              {
                question: "您想测试哪个页面的按钮？",
                options: [
                  { label: "我浏览器里打开的网页", description: "需要已安装浏览器插件" },
                  { label: "本地前端项目页面", description: "工作区里的项目" },
                ],
              },
            ],
          }),
          status: "done",
        }}
        sessionStatus="waiting_for_input"
        onAnswer={onAnswer}
      />,
    )

    fireEvent.click(
      screen.getByRole("button", { name: /我浏览器里打开的网页\s+需要已安装浏览器插件/ }),
    )

    expect(screen.queryByRole("button", { name: "确认" })).toBeNull()
    expect(onAnswer).not.toHaveBeenCalled()
  })

  it("会话已结束的提问保持只读", () => {
    const onAnswer = vi.fn()
    render(
      <ToolCallBlock
        toolCall={{
          id: "ask-3",
          name: "AskUserQuestion",
          arguments: JSON.stringify({
            questions: [
              {
                question: "要继续吗？",
                options: [
                  { label: "继续", description: "保持当前方式" },
                  { label: "换一种", description: "切换方式" },
                ],
              },
            ],
          }),
          status: "done",
        }}
        sessionStatus="completed"
        onAnswer={onAnswer}
      />,
    )

    fireEvent.click(screen.getByRole("button", { name: /继续\s+保持当前方式/ }))

    expect(screen.queryByRole("button", { name: "确认" })).toBeNull()
    expect(onAnswer).not.toHaveBeenCalled()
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
