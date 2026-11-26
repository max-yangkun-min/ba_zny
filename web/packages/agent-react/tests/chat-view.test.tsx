import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { AgentSession, type ResultFeedbackReason } from "@blade-hq/agent-client/internal"
import { ChatView } from "../src/components/ChatView"
import { BladeProvider } from "../src/context"
import { ToolCallBlock } from "../src/chat/ToolCallBlock"
import { makeFakeClient, makeTurn, renderWithClient } from "./helpers"

function realSessionWithWindow(turns: ReturnType<typeof makeTurn>[]): AgentSession {
  const runtime = {
    emitEvent: () => {},
    emitWithAck: async () => ({ ok: true, is_running: false }),
    ensureConnected: async () => {},
    fetchTurnsPage: async () => ({ turns, nextBefore: null, currentMode: "executing" }),
    fetchTurnIndex: async (sessionId: string) => ({ sessionId, items: [] }),
    fetchCommands: async () => [],
    fetchSessionInfo: async () => ({ replay_state: null }),
    updateReplay: async () => null,
    listDir: async () => [],
    countFiles: async () => 0,
    downloadFile: async () => undefined,
    attachAppCli: async () => ({ command: "x", runtime: "local", digest: "d" }),
    onDispose: () => true,
  } as unknown as ConstructorParameters<typeof AgentSession>[1]
  return new AgentSession("real-session", runtime, "connected")
}

describe("ChatView", () => {
  it("真实会话不拿已加载窗口当轨道兜底条目", async () => {
    const turns = [
      makeTurn({ role: "user", blocks: [{ type: "text", content: "第一问" }] }),
      makeTurn({ role: "user", blocks: [{ type: "text", content: "第二问" }] }),
    ]
    const session = realSessionWithWindow(turns)
    await session._bootstrap()
    const client = makeFakeClient({ session })
    renderWithClient(<ChatView sessionId="real-session" />, client)

    await waitFor(() => expect(screen.getByText("第一问")).toBeTruthy())
    expect(document.querySelectorAll("[data-nav-entry-id]")).toHaveLength(0)
  })

  it("发起和追发分别显示请求状态，并打开同一个子会话只读弹窗", async () => {
    const spawnArgs = JSON.stringify({ name: "财务口径核对" })
    const spawnResult = JSON.stringify({ name: "/root/财务口径核对", session_id: "child", execution_request_id: "spawn-1" })
    const parent = AgentSession.fromTurns("parent", [
      makeTurn({ tool_calls: [{
        id: "spawn", tool_name: "builtin:spawn_agent", display_name: "spawn_agent",
        arguments: spawnArgs, result: spawnResult, status: "done",
      }] }),
      makeTurn({ role: "system", blocks: [{
        type: "system_notification",
        content: { title: "本轮已结束", metadata: {
          source_kind: "subagent", event_id: "completed", source_session_id: "child", source_request_id: "spawn-1", status: "completed",
        } },
      }] }),
      makeTurn({ tool_calls: [{
        id: "send", tool_name: "builtin:send_message", display_name: "send_message",
        arguments: JSON.stringify({ name: "/root/财务口径核对", request_id: "send-1" }),
        result: JSON.stringify({ session_id: "child", queued_request_id: "send-1" }), status: "done",
      }] }),
    ])
    const child = AgentSession.fromTurns("child", [
      makeTurn({ role: "user", blocks: [{ type: "text", content: "核对全部财务明细" }] }),
      makeTurn({ role: "assistant", blocks: [{ type: "text", content: [
        "**已核对明细**", "", "| 项目 | 金额 |", "| --- | --- |", "| 收入 | 100 |", "",
        "- 复核完成", "", "```text", "合计 100", "```",
      ].join("\n") }], tool_calls: [{
        id: "old-ask", tool_name: "AskUserQuestion", display_name: "提问", status: "awaiting_answer",
        arguments: JSON.stringify({ questions: [{ question: "旧版提问", header: "金额", options: [
          { label: "确认金额", description: "选择原金额" },
        ], multiSelect: false }] }),
      }] }),
    ])
    const client = makeFakeClient()
    const connect = vi.spyOn(client.hub, "connect").mockImplementation(async (sessionId) =>
      sessionId === "child" ? child : parent)
    renderWithClient(<ChatView sessionId="parent" />, client)
    const links = await screen.findAllByRole("button", { name: /^查看$/ })
    expect(links).toHaveLength(2)
    expect(within(links[0].parentElement!).getByText("已完成")).toBeTruthy()
    expect(within(links[1].parentElement!).getByText("运行中")).toBeTruthy()
    expect(within(links[1].parentElement!).getByText("补充指令")).toBeTruthy()
    expect(screen.queryByText("子智能体已结束")).toBeNull()
    expect(screen.queryByText("本轮已结束")).toBeNull()
    fireEvent.click(links[0])
    const dialog = within(await screen.findByRole("dialog", { name: "财务口径核对 · 只读查看" }))
    expect(await dialog.findByText("核对全部财务明细")).toBeTruthy()
    expect((await dialog.findByText("已核对明细")).tagName).toBe("STRONG")
    expect(dialog.getByRole("table")).toBeTruthy()
    expect(dialog.getByText("复核完成").closest("li")).toBeTruthy()
    expect(dialog.getByText("合计 100").closest("pre")).toBeTruthy()
    expect(dialog.getByText("旧版提问")).toBeTruthy()
    expect(dialog.queryByRole("button", { name: "提交回答" })).toBeNull()
    expect(dialog.queryAllByRole("textbox")).toHaveLength(0)
    expect(dialog.getByText("如需补充要求或继续推进，请在主对话中回复")).toBeTruthy()
    expect(connect).toHaveBeenCalledWith("child", expect.any(Object))
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    fireEvent.click(links[1])
    expect(await within(await screen.findByRole("dialog", { name: "财务口径核对 · 只读查看" }))
      .findByText("已核对明细")).toBeTruthy()
  })

  it.each([
    ["failed", "spawn_agent", "done", "执行失败"],
    ["interrupted", "send_message", "done", "已中断"],
    ["cancelled", "send_message", "done", "已中断"],
    [undefined, "spawn_agent", "done", "已结束"],
    ["unknown", "spawn_agent", "done", "已结束"],
    ["completed", "spawn_agent", "error", "未能启动"],
    ["completed", "send_message", "cancelled", "发送失败"],
  ] as const)("通知终态 %s，工具 %s，调用状态 %s 时显示 %s", async (status, tool, toolStatus, label) => {
    const turns = [
      makeTurn({ tool_calls: [{
        id: "subagent-call", tool_name: `builtin:${tool}`, display_name: tool,
        arguments: JSON.stringify({ name: "/root/核对", request_id: "request" }),
        result: JSON.stringify({ session_id: "child", execution_request_id: "request" }),
        status: toolStatus,
      }] }),
      makeTurn({ role: "system", blocks: [{
        type: "system_notification",
        content: { title: "子智能体回报", metadata: {
          source_kind: "subagent", event_id: "terminal", source_session_id: "child",
          source_request_id: "request", status,
        } },
      }] }),
    ]
    renderWithClient(<ChatView sessionId="parent" />, makeFakeClient({ turns }))
    const link = await screen.findByRole("button", { name: /^查看$/ })
    expect(within(link.parentElement!).getByText(label)).toBeTruthy()
  })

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
    expect(screen.getByRole("button", { name: "会话插件" })).toBeTruthy()
    expect(screen.queryByText("开始对话")).toBeNull()
  })

  it("无消息时渲染空状态", async () => {
    const client = makeFakeClient({ turns: [] })
    renderWithClient(<ChatView sessionId="s1" />, client)

    await waitFor(() => {
      expect(screen.getByText("开始对话")).toBeTruthy()
    })
  })

  it("在输入框上方展示历史任务进度并保持默认收起", async () => {
    const argumentsJson = JSON.stringify({
      plan: [{ step: "同步 SDK 任务进度", status: "in_progress" }],
    })
    const client = makeFakeClient({
      turns: [
        makeTurn({
          role: "assistant",
          blocks: [{ type: "tool_use", content: argumentsJson, tool_call_id: "plan-1" }],
          tool_calls: [
            {
              id: "plan-1",
              tool_name: "update_plan",
              display_name: "更新任务进度",
              arguments: argumentsJson,
              status: "done",
            },
          ],
        }),
      ],
    })
    renderWithClient(<ChatView sessionId="s1" />, client)

    await waitFor(() => expect(screen.getByRole("button", { name: /任务进度/, expanded: false })).toBeTruthy())
    expect(screen.getAllByText("同步 SDK 任务进度")).toHaveLength(2)
    expect(screen.queryByText("UpdatePlan")).toBeNull()
  })

  it("实时成功的 update_plan 会显式触发任务进度展开", async () => {
    let session: AgentSession | null = null
    const client = makeFakeClient({ turns: [] })
    renderWithClient(
      <ChatView sessionId="s1" onSessionReady={(ready) => { session = ready }} />,
      client,
    )
    await waitFor(() => expect(session).not.toBeNull())
    const argumentsJson = JSON.stringify({
      plan: [{ step: "实时同步任务", status: "in_progress" }],
    })

    act(() => {
      ;(session as AgentSession)._handleTurnEnd(
        makeTurn({
          role: "assistant",
          tool_calls: [
            {
              id: "live-plan",
              tool_name: "update_plan",
              display_name: "更新任务进度",
              arguments: argumentsJson,
              result: "Plan updated",
              status: "done",
            },
          ],
        }),
      )
    })

    await waitFor(() => expect(screen.getByRole("button", { name: /任务进度/, expanded: true })).toBeTruthy())
  })

  it("切换会话时不会把上一会话的实时展开信号带到历史计划", async () => {
    const historicalArguments = JSON.stringify({
      plan: [{ step: "历史任务", status: "in_progress" }],
    })
    const client = makeFakeClient({
      turns: [
        makeTurn({
          role: "assistant",
          tool_calls: [
            {
              id: "historical-plan",
              tool_name: "update_plan",
              display_name: "更新任务进度",
              arguments: historicalArguments,
              result: "Plan updated",
              status: "done",
            },
          ],
        }),
      ],
    })
    let readySession: AgentSession | null = null
    const view = render(
      <BladeProvider client={client}>
        <ChatView sessionId="session-a" onSessionReady={(ready) => { readySession = ready }} />
      </BladeProvider>,
    )
    await waitFor(() => expect(readySession?.sessionId).toBe("session-a"))

    act(() => {
      ;(readySession as AgentSession)._handleTurnEnd(
        makeTurn({
          role: "assistant",
          tool_calls: [
            {
              id: "live-plan-a",
              tool_name: "update_plan",
              display_name: "更新任务进度",
              arguments: JSON.stringify({
                plan: [{ step: "A 的实时任务", status: "in_progress" }],
              }),
              result: "Plan updated",
              status: "done",
            },
          ],
        }),
      )
    })
    await waitFor(() => expect(screen.getByRole("button", { name: /任务进度/, expanded: true })).toBeTruthy())

    view.rerender(
      <BladeProvider client={client}>
        <ChatView sessionId="session-b" onSessionReady={(ready) => { readySession = ready }} />
      </BladeProvider>,
    )
    await waitFor(() => expect(readySession?.sessionId).toBe("session-b"))
    expect(screen.getByRole("button", { name: /历史任务/, expanded: false })).toBeTruthy()
    expect(screen.getAllByText("历史任务")).toHaveLength(2)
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
          feedback_eligible: false,
          feedback_scope: "latest_result",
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
    const downloadButton = screen.getByRole("button", { name: "下载文件：季度经营分析报告" })
    fireEvent.click(downloadButton)
    await waitFor(() => {
      expect(downloadFile).toHaveBeenCalledWith(
        "s1",
        "reports/季度经营分析报告.xlsx",
        "季度经营分析报告.xlsx",
      )
      expect((downloadButton as HTMLButtonElement).disabled).toBe(false)
    })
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
          suggestions: ["不应恢复的旧建议"],
          final_artifacts: [
            {
              kind: "link",
              target: "https://example.com/old",
              label: "不应恢复的旧成果",
            },
          ],
          feedback_eligible: false,
          feedback_scope: "latest_result",
        },
      }),
      makeTurn({ role: "user", blocks: [{ type: "text", content: "开始下一轮" }] }),
    ]
    renderWithClient(
      <ChatView sessionId="s1" />,
      makeFakeClient({
        turns,
        listResultFeedback: async () => [
          {
            session_id: "s1",
            assistant_entry_id: assistantId,
            surface: "chat",
            project_id: null,
            helpful: false,
            reason: "incomplete",
            created_at: "2026-08-12T00:00:00Z",
            updated_at: "2026-08-12T00:01:00Z",
          },
        ],
      }),
    )

    await waitFor(() => expect(screen.getByText("开始下一轮")).toBeTruthy())
    expect(screen.queryByText("不应继续显示的小结")).toBeNull()
    expect(screen.queryByText("不应恢复的旧建议")).toBeNull()
    expect(screen.queryByText("不应恢复的旧成果")).toBeNull()
    await waitFor(() => expect(screen.getByText(/你对此轮结果的评价：没帮助/)).toBeTruthy())
    expect(screen.getByText(/内容不完整/)).toBeTruthy()
    expect(screen.queryByText("目前的整体结果有帮助吗？")).toBeNull()
  })

  it("只对最新 eligible 结果展示评分并提交评分", async () => {
    const assistantId = "assistant-eligible"
    const onFollowupInteraction = vi.fn()
    const putResultFeedback = vi.fn(
      async (
        sessionId: string,
        entryId: string,
        body: { helpful: boolean; reason?: ResultFeedbackReason | null },
      ) => ({
        session_id: sessionId,
        assistant_entry_id: entryId,
        surface: "chat" as const,
        project_id: null,
        helpful: body.helpful,
        reason: body.reason ?? null,
        created_at: "2026-08-12T00:00:00Z",
        updated_at: "2026-08-12T00:00:00Z",
      }),
    )
    const turns = [
      makeTurn({
        role: "user",
        blocks: [{ type: "text", content: "完成分析" }],
      }),
      makeTurn({
        id: assistantId,
        turn_id: assistantId,
        role: "assistant",
        blocks: [{ type: "text", content: "分析完成" }],
        post_chat_followup: {
          assistant_entry_id: assistantId,
          recaption: "整体结果已完成",
          suggestions: ["继续优化"],
          final_artifacts: [],
          feedback_eligible: true,
          feedback_scope: "latest_result",
        },
      }),
    ]
    renderWithClient(
      <ChatView sessionId="s1" onFollowupInteraction={onFollowupInteraction} />,
      makeFakeClient({ turns, putResultFeedback }),
    )

    await waitFor(() => expect(screen.getByText("目前的整体结果有帮助吗？")).toBeTruthy())
    const suggestion = screen.getByRole("button", { name: /继续优化/ })
    fireEvent.click(suggestion)
    fireEvent.click(suggestion)
    expect(
      onFollowupInteraction.mock.calls.filter(([event]) => event.type === "suggestion_adopted"),
    ).toHaveLength(1)

    fireEvent.click(screen.getByRole("button", { name: "有帮助" }))
    await waitFor(() =>
      expect(putResultFeedback).toHaveBeenCalledWith("s1", assistantId, {
        helpful: true,
        reason: null,
      }),
    )

    fireEvent.click(screen.getByRole("button", { name: "没帮助" }))
    await waitFor(() =>
      expect(putResultFeedback).toHaveBeenLastCalledWith("s1", assistantId, {
        helpful: false,
        reason: null,
      }),
    )
    await waitFor(() => {
      const submitted = onFollowupInteraction.mock.calls
        .map(([event]) => event)
        .filter((event) => event.type === "result_feedback_submitted")
      expect(submitted.map((event) => event.helpful)).toEqual([true, false])
    })
  })

  it("成果超过三个时先收起多余的，展开后补齐", async () => {
    const assistantId = "assistant-artifacts"
    const turns = [
      makeTurn({
        id: assistantId,
        turn_id: assistantId,
        role: "assistant",
        blocks: [{ type: "text", content: "成果完成" }],
        post_chat_followup: {
          assistant_entry_id: assistantId,
          recaption: "成果完成",
          suggestions: [],
          feedback_eligible: false,
          feedback_scope: "latest_result",
          final_artifacts: [
            { kind: "link", target: "https://example.com/0", label: "成果 0" },
            { kind: "link", target: "https://example.com/1", label: "成果 1" },
            { kind: "link", target: "https://example.com/2", label: "成果 2" },
            { kind: "link", target: "https://example.com/3", label: "成果 3" },
          ],
        },
      }),
    ]
    const onFollowupInteraction = vi.fn()
    renderWithClient(
      <ChatView sessionId="s1" onFollowupInteraction={onFollowupInteraction} />,
      makeFakeClient({ turns }),
    )
    const shownIndexes = () =>
      onFollowupInteraction.mock.calls
        .map(([event]) => event)
        .filter((event) => event.type === "artifact_shown")
        .map((event) => event.artifactIndex)

    await waitFor(() => expect(screen.getByRole("link", { name: /成果 2/ })).toBeTruthy())
    expect(screen.queryByRole("link", { name: /成果 3/ })).toBeNull()
    expect(shownIndexes()).toEqual([0, 1, 2])
    fireEvent.click(screen.getByRole("button", { name: /展开 1 个/ }))
    await waitFor(() => expect(screen.getByRole("link", { name: /成果 3/ })).toBeTruthy())
    expect(shownIndexes()).toEqual([0, 1, 2, 3])
    const link = screen.getByRole("link", { name: /成果 0/ })
    fireEvent.click(link)
    fireEvent.click(link)
    const opened = onFollowupInteraction.mock.calls
      .map(([event]) => event)
      .filter((event) => event.type === "artifact_opened")
    expect(opened).toHaveLength(1)
    expect(opened[0]).toMatchObject({ artifactIndex: 0, artifactKind: "link" })
  })
})

function questionTool(status: "done" | "awaiting_answer") {
  return {
    id: "q",
    name: "AskUserQuestion",
    arguments: JSON.stringify({ questions: [{ question: "继续吗？", options: [{ label: "继续" }] }] }),
    status,
  }
}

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
      expect.any(AbortSignal),
    )
  })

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
    expect(screen.getByText("已结束")).toBeTruthy()
    expect(onAnswer).not.toHaveBeenCalled()
  })

  it("回显选项和补充说明，已有回答时保持只读", () => {
    const onAnswer = vi.fn()
    render(<ToolCallBlock toolCall={questionTool("done")} onAnswer={onAnswer}
      answerData={{ selections: { 0: [0] }, custom: {}, note: "请保留原配置" }} />)
    const option = screen.getByRole("button", { name: "继续" }) as HTMLButtonElement
    expect(option.disabled).toBe(true)
    expect(screen.getByText("请保留原配置")).toBeTruthy()
    expect(screen.queryByText("已结束")).toBeNull()
    expect(screen.queryByRole("button", { name: "确认" })).toBeNull()
  })

  it.each(["reject", "throw", "timeout"] as const)("提交 %s 后解锁并支持切换卡片", async (outcome) => {
    vi.useFakeTimers()
    try {
      const onAnswer = vi.fn(() => {
        if (outcome === "throw") throw new Error("提交失败")
        return outcome === "reject" ? Promise.resolve(false) : new Promise<boolean>(() => {})
      })
      const { rerender } = render(<ToolCallBlock toolCall={questionTool("awaiting_answer")} onAnswer={onAnswer} />)
      fireEvent.click(screen.getByRole("button", { name: "继续" }))
      fireEvent.click(screen.getByRole("button", { name: "确认" }))
      await act(async () => {
        if (outcome === "timeout") await vi.advanceTimersByTimeAsync(30_000)
      })
      expect(screen.queryByText("确认中")).toBeNull()
      expect((screen.getByRole("button", { name: "确认" }) as HTMLButtonElement).disabled).toBe(false)
      rerender(<ToolCallBlock toolCall={{ ...questionTool("awaiting_answer"), id: "another" }} onAnswer={onAnswer} />)
      expect((screen.getByRole("button", { name: "请先选择一个选项" }) as HTMLButtonElement).disabled).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

})

describe("ChatView 页面协作（React）", () => {
  it("同一会话下回调引用变化不会重复触发 onSessionReady", async () => {
    const firstClient = makeFakeClient({ turns: [] })
    const secondClient = makeFakeClient({ turns: [] })
    const onReady = vi.fn()
    const renderChat = (client: ReturnType<typeof makeFakeClient>, sessionId: string, renderNumber: number) => (
      <BladeProvider client={client}>
        <ChatView
          sessionId={sessionId}
          onSessionReady={(session) => onReady(session, renderNumber)}
        />
      </BladeProvider>
    )
    const view = render(renderChat(firstClient, "session-a", 1))

    await waitFor(() => expect(onReady).toHaveBeenCalledTimes(1))
    const firstSession = onReady.mock.calls[0]?.[0]
    expect(firstSession.sessionId).toBe("session-a")
    expect(onReady).toHaveBeenLastCalledWith(firstSession, 1)

    view.rerender(renderChat(firstClient, "session-a", 2))
    view.rerender(renderChat(firstClient, "session-a", 3))
    expect(onReady).toHaveBeenCalledTimes(1)

    view.rerender(renderChat(secondClient, "session-a", 4))
    await waitFor(() => expect(onReady).toHaveBeenCalledTimes(2))
    const replacementSession = onReady.mock.calls[1]?.[0]
    expect(replacementSession.sessionId).toBe("session-a")
    expect(replacementSession).not.toBe(firstSession)
    expect(onReady).toHaveBeenLastCalledWith(replacementSession, 4)

    view.rerender(renderChat(secondClient, "session-b", 5))
    await waitFor(() => expect(onReady).toHaveBeenCalledTimes(3))
    expect(onReady.mock.calls[2]?.[0].sessionId).toBe("session-b")
    expect(onReady.mock.calls[2]?.[1]).toBe(5)
  })

  it("会话就绪后才传入 onSessionReady 仍会交回当前实例", async () => {
    const client = makeFakeClient({ turns: [] })
    const onReady = vi.fn()
    const view = render(
      <BladeProvider client={client}>
        <ChatView sessionId="session-a" />
      </BladeProvider>,
    )

    await waitFor(() => expect(screen.getByText("开始对话")).toBeTruthy())
    view.rerender(
      <BladeProvider client={client}>
        <ChatView sessionId="session-a" onSessionReady={onReady} />
      </BladeProvider>,
    )

    await waitFor(() => expect(onReady).toHaveBeenCalledTimes(1))
    expect(onReady.mock.calls[0]?.[0].sessionId).toBe("session-a")
  })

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

  it("运行中默认提交引导消息，面板展示权威快照并按顺序接线", async () => {
    let session: AgentSession | null = null
    const client = makeFakeClient({ turns: [] })
    renderWithClient(
      <ChatView sessionId="s1" onSessionReady={(s) => { session = s }} />,
      client,
    )
    await waitFor(() => expect(session).not.toBeNull())
    const ready = session as AgentSession | null
    if (!ready) throw new Error("会话未就绪")
    const send = vi.spyOn(ready, "send").mockResolvedValue({status:"accepted",requestId:"panel"})
    const reorderQueuedMessages = vi
      .spyOn(ready, "reorderQueuedMessages")
      .mockResolvedValue({ ok: true, conflict: false, snapshot: null, message: null })

    act(() => {
      ready._handleChatStart()
      ready._handleQueueUpdated({
        session_id: "s1",
        revision: 1,
        paused: false,
        pause_reason: null,
        items: [
          { id: "q1", content: "第一条", position: 1, version: 1, status: "pending", created_at: "t", updated_at: "t" },
          { id: "q2", content: "第二条", position: 2, version: 1, status: "pending", created_at: "t", updated_at: "t" },
        ],
      })
    })

    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(2))

    const textarea = screen.getByLabelText("聊天输入")
    fireEvent.change(textarea, { target: { value: "排队这条" } })
    fireEvent.keyDown(textarea, { key: "Enter" })
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        "排队这条",
        expect.objectContaining({ mode: "executing", queueWhenRunning: false }),
      ),
    )

    fireEvent.keyDown(screen.getByRole("button", { name: /调整第 2 条的顺序/ }), {
      key: "ArrowUp",
      altKey: true,
    })
    await waitFor(() =>
      expect(reorderQueuedMessages).toHaveBeenCalledWith(1, ["q2", "q1"]),
    )
  })
})

it("执行准备受阻时提示联系管理员，恢复后清除且不宣告执行失败", async () => {
  const session = realSessionWithWindow([])
  await session._bootstrap()
  const client = makeFakeClient({ session })
  renderWithClient(<ChatView sessionId="real-session" />, client)
  act(() => session._handleTurnEvents([{ type: "chat:preparation", payload: {
    run_id: "blocked-run", preparation_error: { requestId: "request-one", runId: "blocked-run", code: "sandbox_capacity_unavailable", message: "当前无法分配执行环境，请联系管理员检查沙盒容量。输入已保留，正在等待恢复。" },
  } }]))
  await waitFor(() => expect(screen.getByText(/请联系管理员检查沙盒容量/)).toBeTruthy())
  expect(session.getState().isStreaming).toBe(false)
  expect(session.getState().lastRun).toBeNull()
  act(() => session._handleTurnEvents([{ type: "chat:preparation", payload: { run_id: "blocked-run", preparation_error: null } }]))
  await waitFor(() => expect(screen.queryByText(/请联系管理员检查沙盒容量/)).toBeNull())
})
