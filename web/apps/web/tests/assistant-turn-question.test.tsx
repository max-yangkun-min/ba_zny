import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { AssistantTurnBlock, collectTurnMessages, getPersistentAskUserQuestions } from "@blade-hq/agent-react/internal"
import type { ChatMessage, ToolCallInfo } from "../src/agent/schemas/message"

function makeQuestion(status: ToolCallInfo["status"]): ChatMessage {
  return {
    role: "assistant",
    content: "",
    status: status === "awaiting_answer" ? "paused" : "completed",
    tool_calls: [
      {
        id: "ask-1",
        name: "ask_user_question",
        arguments: JSON.stringify({
          questions: [
            {
              question: "请选择部署方式",
              options: [
                { label: "云端", description: "由平台托管" },
                { label: "本地", description: "部署到本地环境" },
              ],
            },
          ],
        }),
        status,
      },
    ],
  }
}

function renderQuestion({
  isStreaming,
  status,
  sessionStatus,
}: {
  isStreaming: boolean
  status: ToolCallInfo["status"]
  sessionStatus: string
}) {
  const queryClient = new QueryClient()
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <AssistantTurnBlock
        turnKey="turn-1"
        sessionId="session-1"
        messages={[makeQuestion(status)]}
        isStreaming={isStreaming}
        sessionStatus={sessionStatus}
      />
    </QueryClientProvider>,
  )
}

function renderFileWrite(isStreaming: boolean) {
  const queryClient = new QueryClient()
  const message: ChatMessage = {
    role: "assistant",
    content: "文件已经更新。",
    status: isStreaming ? "streaming" : "completed",
    tool_calls: [
      {
        id: "write-1",
        name: "Write",
        arguments: JSON.stringify({ file_path: "report.md", content: "# Report" }),
        status: "done",
      },
    ],
  }

  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <AssistantTurnBlock
        turnKey="turn-with-file"
        sessionId="session-1"
        messages={[message]}
        isStreaming={isStreaming}
        sessionStatus={isStreaming ? "running" : "completed"}
      />
    </QueryClientProvider>,
  )
}

describe("AssistantTurnBlock AskUserQuestion", () => {
  it("历史中的失败提问不显示错误卡片，也不丢失整条 assistant 消息", () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <AssistantTurnBlock
          turnKey="invalid-turn"
          sessionId="session-1"
          messages={[
            {
              role: "assistant",
              content: "我准备确认上线方式。",
              status: "completed",
              tool_calls: [
                {
                  id: "invalid-ask",
                  name: "AskUserQuestion",
                  arguments: JSON.stringify({
                    questions: [{ label: "继续", description: "继续执行" }],
                  }),
                  result: JSON.stringify({
                    error: "第 1 个问题缺少问题文本",
                    error_code: "invalid_questions",
                  }),
                  status: "error",
                },
                {
                  id: "failed-ask-with-valid-arguments",
                  name: "AskUserQuestion",
                  arguments: JSON.stringify({
                    questions: [{ question: "要上线吗？", options: [{ label: "继续" }] }],
                  }),
                  result: JSON.stringify({ error: "提问工具执行失败" }),
                  status: "error",
                },
              ],
            },
          ]}
          isStreaming={false}
          sessionStatus="completed"
        />
      </QueryClientProvider>,
    )

    expect(html).toContain("我准备确认上线方式。")
    expect(html).not.toContain("这次提问未能生成")
    expect(html).not.toContain("第 1 个问题缺少问题文本")
    expect(html).not.toContain("要上线吗？")
  })

  it("流式生成和生成停止后都保持展示题卡", () => {
    const streaming = renderQuestion({
      isStreaming: true,
      status: "awaiting_answer",
      sessionStatus: "waiting_for_input",
    })
    const stopped = renderQuestion({
      isStreaming: false,
      status: "done",
      sessionStatus: "waiting_for_input",
    })

    expect(streaming).toContain("请选择部署方式")
    expect(stopped).toContain("请选择部署方式")
    expect(stopped).not.toContain("详情 ·")
  })

  it("历史对话中的已回答题卡仍保持展示", () => {
    const history = renderQuestion({
      isStreaming: false,
      status: "done",
      sessionStatus: "completed",
    })

    expect(history).toContain("请选择部署方式")
    expect(history).not.toContain("详情 ·")
  })

  it("子智能体的题卡在生成停止后仍保持展示", () => {
    const rootMessage: ChatMessage = {
      role: "assistant",
      content: "",
      status: "paused",
      tool_calls: [
        {
          id: "agent-1",
          name: "Agent",
          arguments: JSON.stringify({ description: "部署助手" }),
          status: "awaiting_answer",
        },
      ],
    }
    const childQuestion = {
      ...makeQuestion("done"),
      loop_name: "child-loop",
    }
    const turnMessages = collectTurnMessages({
      rootMessages: [rootMessage],
      sessionMessages: [rootMessage, childQuestion],
      agentLoops: {
        "child-loop": {
          toolCallId: "agent-1",
        },
      },
    })
    const questions = getPersistentAskUserQuestions(turnMessages)

    expect(questions).toHaveLength(1)
    expect(questions[0]?.toolCall.arguments).toContain("请选择部署方式")
  })
})

describe("AssistantTurnBlock 文件交付卡片", () => {
  it("流式生成中不展示文件交付卡片，回合完成后与历史加载一致展示", () => {
    expect(renderFileWrite(true)).not.toContain("file-delivery-card")
    const completedHtml = renderFileWrite(false)
    expect(completedHtml).toContain("file-delivery-card")
    expect(completedHtml).toContain("report.md")
    expect(completedHtml).toContain("新建")
  })
})
