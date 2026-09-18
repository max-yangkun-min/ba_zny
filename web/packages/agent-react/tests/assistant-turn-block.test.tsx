import { fireEvent, render, screen } from "@testing-library/react"
import type { ChatMessage, ToolCallInfo } from "@blade-hq/agent-client"
import { describe, expect, it, vi } from "vitest"
import { AssistantTurnBlock } from "../src/components/AssistantTurnBlock"

function reasoningMessage(
  entryId: string,
  reasoning: string,
  status: ChatMessage["status"],
): ChatMessage {
  return {
    role: "assistant",
    content: "",
    entry_id: entryId,
    reasoning,
    status,
  }
}

describe("AssistantTurnBlock 流式思考", () => {
  const messages = [
    reasoningMessage("assistant-1", "旧思考", "completed"),
    reasoningMessage("assistant-2", "最后的思考", "streaming"),
  ]

  it("流式中默认展开且只展示最新思考", () => {
    render(<AssistantTurnBlock messages={messages} sessionId="stream-reasoning" isStreaming />)

    const summary = screen.getByTestId("assistant-execution-summary")
    expect(summary.getAttribute("aria-expanded")).toBe("true")
    expect(screen.queryByText("旧思考")).toBeNull()
    const latestThinking = screen.getByRole("button", { name: "正在思考" })
    fireEvent.click(latestThinking)
    expect(screen.getByText("最后的思考")).toBeTruthy()
  })

  it("流式结束后不再显示思考详情", () => {
    const completedMessages = messages.map((message) => ({
      ...message,
      status: "completed" as const,
    }))
    render(<AssistantTurnBlock messages={completedMessages} sessionId="completed-reasoning" />)

    fireEvent.click(screen.getByTestId("assistant-execution-summary"))
    expect(screen.queryByRole("button", { name: "已思考" })).toBeNull()
  })
})

describe("AssistantTurnBlock 生成占位", () => {
  it("展示自动注入的记忆引用", () => {
    render(
      <AssistantTurnBlock
        messages={[{
          role: "assistant",
          content: "已按偏好处理",
          entry_id: "memory-assistant",
          status: "completed",
          memory_refs: [{ id: 1, content_preview: "用户偏好中文", skill_name: null }],
        }]}
      />,
    )
    expect(screen.getByText("参考了历史经验（1）")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: /参考了历史经验/ }))
    expect(screen.getByText("用户偏好中文")).toBeTruthy()
  })

  it("空流式轮隐藏生成文案并保留可访问状态", () => {
    const messages: ChatMessage[] = [{
      role: "assistant",
      content: "",
      entry_id: "pending-assistant",
      status: "streaming",
    }]
    const { container, rerender } = render(
      <AssistantTurnBlock messages={messages} sessionId="pending-session" isStreaming />,
    )

    const turn = container.querySelector(".blade-chat-assistant-turn")
    expect(turn?.getAttribute("aria-busy")).toBe("true")
    expect(screen.queryByText("正在生成...")).toBeNull()

    rerender(
      <AssistantTurnBlock
        messages={[{ ...messages[0], content: "首段流式正文" }]}
        sessionId="pending-session"
        isStreaming
      />,
    )
    expect(screen.getByText("首段流式正文")).toBeTruthy()
  })
})

describe("AssistantTurnBlock 执行过程折叠", () => {
  const messages: ChatMessage[] = [
    {
      role: "assistant",
      content: "最终回复",
      reasoning: "执行过程",
      entry_id: "sdk-execution-1",
      status: "completed",
      duration_ms: 376_000,
      tool_calls: [
        {
          id: "sdk-tool-1",
          name: "Bash",
          arguments: JSON.stringify({ description: "分析订单数据" }),
          status: "done",
        },
        {
          id: "sdk-agent-1",
          name: "Agent",
          arguments: JSON.stringify({ description: "收集竞品信息" }),
          result: "已完成竞品收集",
          status: "done",
        },
        {
          id: "sdk-multi-edit-1",
          name: "multi_edit",
          arguments: JSON.stringify({
            description: "批量更新销售报告",
            file_path: "/workspace/销售报告.md",
          }),
          status: "done",
        },
      ],
    },
  ]

  it("默认折叠并始终显示最终回复，普通模式不展示工具文件路径", () => {
    render(<AssistantTurnBlock messages={messages} sessionId="sdk-session" />)

    const summary = screen.getByTestId("assistant-execution-summary")
    expect(summary.textContent).toContain("执行完成 6分16秒")
    expect(summary.getAttribute("aria-expanded")).toBe("false")
    expect(screen.getByText("最终回复")).toBeTruthy()
    expect(screen.queryByRole("button", { name: /思考过程/ })).toBeNull()

    fireEvent.click(summary)
    expect(summary.getAttribute("aria-expanded")).toBe("true")
    expect(screen.queryByRole("button", { name: "已思考" })).toBeNull()
    expect(screen.getByText("命令执行：分析订单数据")).toBeTruthy()
    expect(screen.getByText("文件处理：批量更新销售报告")).toBeTruthy()
    expect(screen.queryByText("文件：/workspace/销售报告.md")).toBeNull()
    const agentCard = screen.getByText("收集竞品信息").closest("details")!
    expect(agentCard.open).toBe(false)
    fireEvent.click(agentCard.querySelector("summary")!)
    expect(agentCard.open).toBe(true)
    expect(screen.getByText("已完成竞品收集")).toBeTruthy()
    expect(screen.queryByText("参数")).toBeNull()
    expect(screen.getByText("最终回复")).toBeTruthy()
  })

  it("text-before-tool 在折叠和展开模式都只显示一次", () => {
    const orderedMessage: ChatMessage = {
      role: "assistant",
      content: "工具前的说明",
      entry_id: "sdk-text-before-tool",
      status: "completed",
      blocks: [
        { type: "text", content: "工具前的说明" },
        { type: "tool_use", content: "{}", tool_call_id: "sdk-ordered-tool" },
      ],
      tool_calls: [{
        id: "sdk-ordered-tool",
        name: "Bash",
        arguments: "{}",
        status: "done",
      }],
    }
    render(<AssistantTurnBlock messages={[orderedMessage]} sessionId="sdk-ordered-session" />)

    const summary = screen.getByTestId("assistant-execution-summary")
    expect(summary.getAttribute("aria-expanded")).toBe("false")
    expect(screen.getAllByText("工具前的说明")).toHaveLength(1)

    fireEvent.click(summary)
    expect(summary.getAttribute("aria-expanded")).toBe("true")
    expect(screen.getAllByText("工具前的说明")).toHaveLength(1)
  })

  it("展开时按 text-tool-text 的块顺序渲染", () => {
    const message: ChatMessage = {
      role: "assistant",
      content: "前置说明后置结论",
      entry_id: "sdk-interleaved-parts",
      status: "completed",
      blocks: [
        { type: "text", content: "前置说明" },
        { type: "tool_use", content: "{}", tool_call_id: "sdk-middle-tool" },
        { type: "text", content: "后置结论" },
      ],
      tool_calls: [{ id: "sdk-middle-tool", name: "Bash", arguments: "{}", status: "done" }],
    }
    render(<AssistantTurnBlock messages={[message]} sessionId="sdk-interleaved-session" />)
    fireEvent.click(screen.getByTestId("assistant-execution-summary"))

    const before = screen.getByText("前置说明")
    const tool = screen.getByText("命令执行")
    const after = screen.getByText("后置结论")
    expect(before.compareDocumentPosition(tool) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(tool.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("有序 text part 保留结构化附件", () => {
    const structuredContent: ChatMessage["content"] = [
      { type: "text", text: "附件说明" },
      { type: "image_url", image_url: { url: "https://example.com/ordered.png" } },
    ]
    render(<AssistantTurnBlock messages={[{
      role: "assistant",
      content: structuredContent,
      entry_id: "sdk-structured-part",
      status: "completed",
      blocks: [
        { type: "text", content: structuredContent },
        { type: "tool_use", content: "{}", tool_call_id: "sdk-structured-tool" },
      ],
      tool_calls: [{ id: "sdk-structured-tool", name: "Bash", arguments: "{}", status: "done" }],
    }]} sessionId="sdk-structured-session" />)
    fireEvent.click(screen.getByTestId("assistant-execution-summary"))

    expect(screen.getByRole("img").getAttribute("src")).toBe("https://example.com/ordered.png")
    expect(screen.queryByText("[object Object]")).toBeNull()
  })

  it("失败回合保留已生成正文并明确标记失败", () => {
    render(
      <AssistantTurnBlock
        messages={[{
          role: "assistant",
          content: "保留的部分回复",
          entry_id: "sdk-failed-message-1",
          status: "failed",
        }]}
        sessionId="sdk-failed-message-session"
      />,
    )

    expect(screen.getByText("生成失败")).toBeTruthy()
    expect(screen.getByText("保留的部分回复")).toBeTruthy()
  })

  it("自定义工具的原始名称不作为业务标签展示", () => {
    render(
      <AssistantTurnBlock
        messages={[{
          role: "assistant",
          content: "已完成查询",
          entry_id: "sdk-custom-tool-1",
          status: "completed",
          tool_calls: [{
            id: "sdk-custom-tool-call-1",
            name: "custom:query_orders",
            display_name: "query_orders",
            arguments: "{}",
            status: "done",
          }],
        }]}
        sessionId="sdk-custom-tool-session"
      />,
    )

    fireEvent.click(screen.getByTestId("assistant-execution-summary"))
    expect(screen.getByTestId("execution-tool-intent").textContent).toBe("执行步骤")
    expect(screen.queryByText(/query_orders/)).toBeNull()
  })

  it("自定义工具的业务展示名只显示一次", () => {
    render(
      <AssistantTurnBlock
        messages={[{
          role: "assistant",
          content: "已完成查询",
          entry_id: "sdk-custom-display-name-1",
          status: "completed",
          tool_calls: [{
            id: "sdk-custom-display-name-call-1",
            name: "custom:query_orders",
            display_name: "查询订单",
            arguments: "{}",
            status: "done",
          }],
        }]}
        sessionId="sdk-custom-display-name-session"
      />,
    )

    fireEvent.click(screen.getByTestId("assistant-execution-summary"))
    expect(screen.getByTestId("execution-tool-intent").textContent).toBe("查询订单")
  })

  it("等待输入时问题卡始终显示在折叠区外", () => {
    render(
      <AssistantTurnBlock
        messages={[
          {
            role: "assistant",
            content: "需要确认输出格式",
            entry_id: "sdk-question-1",
            status: "paused",
            tool_calls: [
              {
                id: "sdk-ask-question-1",
                name: "AskUserQuestion",
                arguments: JSON.stringify({
                  questions: [{ question: "请选择格式", options: [{ label: "PDF" }] }],
                }),
                status: "awaiting_answer",
              },
            ],
          },
        ]}
        sessionId="sdk-question-session"
        sessionStatus="waiting_for_input"
      />,
    )

    expect(screen.getByTestId("assistant-execution-summary").getAttribute("aria-expanded")).toBe(
      "false",
    )
    expect(screen.getByText("等待输入")).toBeTruthy()
    expect(screen.getByText("请选择格式")).toBeTruthy()
  })

  it("已回答的历史提问不再显示等待输入", () => {
    render(
      <AssistantTurnBlock
        messages={[
          {
            role: "assistant",
            content: "已按 PDF 格式继续执行",
            entry_id: "sdk-answered-question-1",
            status: "paused",
            tool_calls: [
              {
                id: "sdk-answered-question-call-1",
                name: "AskUserQuestion",
                arguments: JSON.stringify({
                  questions: [{ question: "请选择格式", options: [{ label: "PDF" }] }],
                }),
                status: "done",
              },
            ],
          },
        ]}
        sessionId="sdk-answered-question-session"
        sessionStatus="waiting_for_input"
      />,
    )

    expect(screen.getByTestId("assistant-execution-summary").textContent).toContain("执行完成")
    expect(screen.queryByText("等待输入")).toBeNull()
  })

  it("流式过程中可展开也可真实收起", () => {
    render(
      <AssistantTurnBlock
        messages={[{ ...messages[0], entry_id: "sdk-running-1", status: "streaming" }]}
        sessionId="sdk-running-session"
        isStreaming
      />,
    )

    const summary = screen.getByTestId("assistant-execution-summary")
    expect(summary.textContent).toContain("正在执行")
    expect(summary.getAttribute("aria-expanded")).toBe("true")
    fireEvent.click(summary)
    expect(summary.getAttribute("aria-expanded")).toBe("false")
    expect(screen.queryByRole("button", { name: "正在思考" })).toBeNull()
    fireEvent.click(summary)
    expect(summary.getAttribute("aria-expanded")).toBe("true")
    expect(screen.queryByRole("button", { name: "已思考" })).toBeNull()
    expect(screen.getByText("最终回复")).toBeTruthy()
  })

  it("流式工具失败后自动展开并显示失败摘要", () => {
    const pendingMessage: ChatMessage = {
      role: "assistant",
      content: "",
      entry_id: "sdk-failed-tool-1",
      status: "streaming",
      tool_calls: [
        {
          id: "sdk-failed-tool-call-1",
          name: "Bash",
          arguments: "{}",
          status: "pending",
        },
      ],
    }
    const { rerender } = render(
      <AssistantTurnBlock
        messages={[pendingMessage]}
        sessionId="sdk-failed-tool-session"
        isStreaming
      />,
    )

    expect(screen.getByTestId("assistant-execution-summary").getAttribute("aria-expanded")).toBe(
      "true",
    )

    rerender(
      <AssistantTurnBlock
        messages={[
          {
            ...pendingMessage,
            status: "completed",
            tool_calls: [{ ...pendingMessage.tool_calls![0], status: "error" }],
          },
        ]}
        sessionId="sdk-failed-tool-session"
      />,
    )

    const summary = screen.getByTestId("assistant-execution-summary")
    expect(summary.textContent).toContain("执行失败")
    expect(summary.getAttribute("aria-expanded")).toBe("true")
  })

  it("工具失败后恢复成功时标记为部分步骤失败", () => {
    render(
      <AssistantTurnBlock
        messages={[
          {
            role: "assistant",
            content: "",
            entry_id: "sdk-recovered-error-1",
            status: "completed",
            tool_calls: [
              {
                id: "sdk-recovered-error-call-1",
                name: "Bash",
                arguments: "{}",
                status: "error",
              },
            ],
          },
          {
            role: "assistant",
            content: "已换用其他方式完成任务",
            entry_id: "sdk-recovered-error-2",
            status: "completed",
          },
        ]}
        sessionId="sdk-recovered-error-session"
      />,
    )

    const summary = screen.getByTestId("assistant-execution-summary")
    expect(summary.textContent).toContain("执行完成 · 部分步骤失败")
    expect(summary.textContent).not.toBe("执行失败")
  })

  it("非文本最终回复在异常恢复后常驻折叠区外", () => {
    render(
      <AssistantTurnBlock
        messages={[
          {
            role: "assistant",
            content: "",
            entry_id: "sdk-attachment-recovered-1",
            status: "completed",
            tool_calls: [
              {
                id: "sdk-attachment-recovered-call-1",
                name: "Bash",
                arguments: "{}",
                status: "error",
              },
            ],
          },
          {
            role: "assistant",
            content: [
              { type: "image_url", image_url: { url: "https://example.com/result.png" } },
              { type: "file", name: "结果报告.pdf", data: "data:application/pdf;base64,AA==" },
            ],
            entry_id: "sdk-attachment-recovered-2",
            status: "completed",
          },
        ]}
        sessionId="sdk-attachment-recovered-session"
      />,
    )

    const summary = screen.getByTestId("assistant-execution-summary")
    expect(summary.textContent).toContain("执行完成 · 部分步骤失败")
    expect(summary.getAttribute("aria-expanded")).toBe("true")
    expect(screen.getByAltText("消息附件")).toBeTruthy()
    expect(screen.getByTitle("结果报告.pdf")).toBeTruthy()
  })

  it("子消息失败后根轮次恢复成功时标记为部分步骤失败", () => {
    render(
      <AssistantTurnBlock
        messages={[
          {
            role: "assistant",
            content: "子智能体执行失败",
            entry_id: "sdk-message-recovered-1",
            status: "failed",
          },
          {
            role: "assistant",
            content: "根智能体已改用其他方式完成任务",
            entry_id: "sdk-message-recovered-2",
            status: "completed",
            reasoning: "重新规划执行路径",
          },
        ]}
        sessionId="sdk-message-recovered-session"
      />,
    )

    const summary = screen.getByTestId("assistant-execution-summary")
    expect(summary.textContent).toContain("执行完成 · 部分步骤失败")
    expect(summary.textContent).not.toBe("执行失败")
  })

  it("混合异常按最后出现的取消状态显示中断", () => {
    render(
      <AssistantTurnBlock
        messages={[
          {
            role: "assistant",
            content: "",
            entry_id: "sdk-mixed-status-1",
            status: "completed",
            tool_calls: [
              {
                id: "sdk-mixed-error-1",
                name: "Bash",
                arguments: "{}",
                status: "error",
              },
            ],
          },
          {
            role: "assistant",
            content: "正在改用其他方式",
            entry_id: "sdk-mixed-status-2",
            status: "completed",
          },
          {
            role: "assistant",
            content: "",
            entry_id: "sdk-mixed-status-3",
            status: "completed",
            tool_calls: [
              {
                id: "sdk-mixed-cancelled-1",
                name: "Bash",
                arguments: "{}",
                status: "cancelled",
              },
            ],
          },
        ]}
        sessionId="sdk-mixed-status-session"
      />,
    )

    const summary = screen.getByTestId("assistant-execution-summary")
    expect(summary.textContent).toContain("执行已中断")
    expect(summary.textContent).not.toContain("部分步骤失败")
  })

  it("不同聊天实例不共享匿名轮次的展开状态", () => {
    const anonymousMessages: ChatMessage[] = [
      {
        role: "assistant",
        content: "匿名轮次回复",
        status: "completed",
        tool_calls: [
          {
            id: "anonymous-tool-1",
            name: "Bash",
            arguments: "{}",
            status: "done",
          },
        ],
      },
    ]
    render(<AssistantTurnBlock messages={anonymousMessages} />)
    fireEvent.click(screen.getByTestId("assistant-execution-summary"))
    expect(screen.getByTestId("assistant-execution-summary").getAttribute("aria-expanded")).toBe(
      "true",
    )

    render(<AssistantTurnBlock messages={anonymousMessages} />)
    const summaries = screen.getAllByTestId("assistant-execution-summary")
    expect(summaries[0].getAttribute("aria-expanded")).toBe("true")
    expect(summaries[1].getAttribute("aria-expanded")).toBe("false")
  })

  it("新挂载的聊天不继承已卸载轮次的展开状态", () => {
    const anonymousMessages: ChatMessage[] = [
      {
        role: "assistant",
        content: "重置前的回复",
        status: "completed",
        tool_calls: [
          {
            id: "reset-tool-1",
            name: "Bash",
            arguments: "{}",
            status: "done",
          },
        ],
      },
    ]
    const oldChat = render(<AssistantTurnBlock messages={anonymousMessages} />)
    fireEvent.click(screen.getByTestId("assistant-execution-summary"))
    oldChat.unmount()

    render(<AssistantTurnBlock messages={anonymousMessages} />)
    expect(screen.getByTestId("assistant-execution-summary").getAttribute("aria-expanded")).toBe(
      "false",
    )
  })

  it("纯 LLM 的同名 update_plan 工具仍交给自定义 renderer", () => {
    const renderer = vi.fn(() => <div>自定义进度工具结果</div>)
    render(
      <AssistantTurnBlock
        messages={[
          {
            role: "assistant",
            content: "",
            status: "streaming",
            tool_calls: [
              {
                id: "llm-update-plan",
                name: "update_plan",
                arguments: JSON.stringify({ custom: true }),
                status: "done",
              },
            ],
          },
        ]}
        isStreaming
        renderers={{ toolCall: renderer }}
      />,
    )

    expect(screen.getByText("自定义进度工具结果")).toBeTruthy()
    expect(renderer).toHaveBeenCalledWith(expect.objectContaining({ id: "llm-update-plan" }))
  })

  it("任务面板只隐藏能成功表达的 update_plan，失败和非法参数仍显示在执行过程", () => {
    const renderer = vi.fn((toolCall: ToolCallInfo) => <div>{toolCall.id}</div>)
    render(
      <AssistantTurnBlock
        messages={[
          {
            role: "assistant",
            content: "",
            status: "completed",
            tool_calls: [
              {
                id: "valid-plan",
                name: "update_plan",
                arguments: '{"plan":[{"step":"完成验证","status":"completed"}]}',
                status: "done",
              },
              {
                id: "failed-plan",
                name: "update_plan",
                arguments: '{"plan":[]}',
                result: "Invalid plan",
                status: "error",
              },
              {
                id: "malformed-plan",
                name: "update_plan",
                arguments: '{"unexpected":true}',
                status: "done",
              },
              {
                id: "stale-pending-plan",
                name: "update_plan",
                arguments: '{"plan":[{"step":"未完成尝试","status":"pending"}]}',
                status: "pending",
              },
            ],
          },
          {
            role: "assistant",
            content: "",
            status: "streaming",
            tool_calls: [
              {
                id: "live-pending-plan",
                name: "update_plan",
                arguments: '{"plan":[{"step":"正在更新","status":"pending"}]}',
                status: "pending",
              },
            ],
          },
        ]}
        hidePlanUpdateTools
        renderers={{ toolCall: renderer }}
      />,
    )

    expect(screen.queryByText("valid-plan")).toBeNull()
    expect(screen.getByText("failed-plan")).toBeTruthy()
    expect(screen.getByText("malformed-plan")).toBeTruthy()
    expect(screen.getByText("stale-pending-plan")).toBeTruthy()
    expect(screen.queryByText("live-pending-plan")).toBeNull()
  })
})

// 提问工具既可以从专区渲染器出去，也可能被通用工具渲染器接管——两者的优先级是
// 公开契约（README 写明），配错会让接入方拿到一张点不动的提问卡。
describe("AssistantTurnBlock 渲染器分派", () => {
  const questionTurn: ChatMessage[] = [
    {
      role: "assistant",
      content: "",
      entry_id: "sdk-dispatch-question",
      status: "paused",
      tool_calls: [
        {
          id: "sdk-dispatch-ask",
          name: "AskUserQuestion",
          arguments: JSON.stringify({
            questions: [{ question: "请选择格式", options: [{ label: "PDF" }] }],
          }),
          status: "awaiting_answer",
        },
      ],
    },
  ]

  it("配了 askUserQuestion 时，提问工具走专属渲染器而不是通用 toolCall", () => {
    const toolCall = vi.fn(() => <div data-testid="generic-tool" />)
    const askUserQuestion = vi.fn(() => <div data-testid="ask-renderer" />)

    render(
      <AssistantTurnBlock
        messages={questionTurn}
        sessionId="sdk-dispatch-1"
        sessionStatus="waiting_for_input"
        renderers={{ toolCall, askUserQuestion }}
      />,
    )

    expect(screen.getByTestId("ask-renderer")).toBeTruthy()
    expect(askUserQuestion).toHaveBeenCalledTimes(1)
    expect(toolCall).not.toHaveBeenCalled()
  })

  it("只配 toolCall 时，提问工具仍从通用渲染器出去", () => {
    const toolCall = vi.fn(() => <div data-testid="generic-tool" />)

    render(
      <AssistantTurnBlock
        messages={questionTurn}
        sessionId="sdk-dispatch-2"
        sessionStatus="waiting_for_input"
        renderers={{ toolCall }}
      />,
    )

    expect(screen.getByTestId("generic-tool")).toBeTruthy()
    expect(toolCall).toHaveBeenCalledWith(expect.objectContaining({ name: "AskUserQuestion" }))
  })

  it("classNames.toolRow 落在执行过程的工具行上", () => {
    render(
      <AssistantTurnBlock
        messages={[
          {
            role: "assistant",
            content: "读完了",
            entry_id: "sdk-tool-row",
            status: "completed",
            tool_calls: [
              { id: "sdk-tool-row-read", name: "Read", arguments: '{"path":"a.md"}', status: "done" },
            ],
          },
        ]}
        sessionId="sdk-tool-row-session"
        classNames={{ toolRow: "my-tool-row" }}
      />,
    )

    fireEvent.click(screen.getByTestId("assistant-execution-summary"))
    const row = document.querySelector('.blade-chat-tool-row[part="tool-row"].my-tool-row')
    expect(row).not.toBeNull()
  })
})

describe("提问卡的加载与出错态", () => {
  const base = {
    role: "assistant" as const,
    content: "",
    entry_id: "sdk-ask-fallback",
    status: "streaming" as const,
  }

  it("加载态带提问卡的锚点、part 与槽位", () => {
    render(
      <AssistantTurnBlock
        messages={[
          {
            ...base,
            tool_calls: [
              { id: "ask-loading", name: "AskUserQuestion", arguments: "", status: "pending" },
            ],
          },
        ]}
        sessionId="sdk-ask-fallback-1"
        isStreaming
        classNames={{ askCard: "my-ask-card" }}
      />,
    )

    expect(document.querySelector('.blade-chat-ask-card[part="ask-card"].my-ask-card')).not.toBeNull()
  })

  it("解析失败时同样带这些钩子", () => {
    render(
      <AssistantTurnBlock
        messages={[
          {
            ...base,
            tool_calls: [
              { id: "ask-broken", name: "AskUserQuestion", arguments: "{", result: "坏数据", status: "done" },
            ],
          },
        ]}
        sessionId="sdk-ask-fallback-2"
        classNames={{ askCard: "my-ask-card" }}
      />,
    )

    expect(document.querySelector('.blade-chat-ask-card[part="ask-card"].my-ask-card')).not.toBeNull()
  })
})
