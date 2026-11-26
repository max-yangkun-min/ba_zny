// @vitest-environment jsdom

import { fireEvent, render as rtlRender, screen } from "@testing-library/react"
import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { describe, expect, it, vi } from "vitest"
import type { ChatMessage } from "@blade-hq/agent-client/internal"
import { AgentLoopBlock } from "../../src/chat/AgentLoopBlock"
import { FileEditRenderer } from "../../src/chat/tool-renderers/FileEditRenderer"
import {
  ChatTestProviders,
  registerFakeSession,
  renderChat,
  renderChatStatic,
  setTestEnvironment,
  setTestRenderMode,
} from "./test-harness"
import {
  AssistantTurnBlock,
  defaultTurnDisplayMode,
  formatExecutionDuration,
  getExecutionDurationMs,
} from "../../src/chat/AssistantTurnBlock"

vi.mock("../../src/chat/markdown/MarkdownContent", () => ({
  MarkdownContent: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

setTestEnvironment({
  ToolUiCard: ({ card }: { card: { title?: string } }) => (
    <div data-testid="inline-resource">{card.title ?? "内联结果"}</div>
  ),
})

vi.hoisted(() => {
  const values = new Map<string, string>()
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
      clear: () => values.clear(),
    },
  })
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (media: string) => ({
      matches: false,
      media,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  })
})

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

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

  it("流式中默认展开且只展示最新思考状态", () => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="turn-1"
        sessionId="session-1"
        messages={messages}
        isStreaming
        forceExpanded
      />,
    )

    expect(html).not.toContain(">已思考<")
    expect(html).toContain("正在思考")
  })

  it("isReasoningRevealing=false 时即使 isStreaming 仍为 true 也显示已思考", () => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="turn-1"
        sessionId="session-1"
        messages={messages}
        isStreaming
        isReasoningRevealing={false}
        forceExpanded
      />,
    )

    expect(html).toContain("已思考")
    expect(html).not.toContain("正在思考")
  })

  it("isReasoningRevealing 缺省时保持旧行为（等同于跟着 isStreaming 走）", () => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="turn-1"
        sessionId="session-1"
        messages={messages}
        isStreaming
        forceExpanded
      />,
    )

    expect(html).not.toContain(">已思考<")
    expect(html).toContain("正在思考")
  })

  it("执行结束后常规模式不显示已思考", () => {
    const completedMessages = messages.map((message) => ({
      ...message,
      status: "completed" as const,
    }))
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="turn-1"
        sessionId="session-1"
        messages={completedMessages}
        forceExpanded
      />,
    )

    expect(html).not.toContain("已思考")
  })

  it("展开的流式子智能体也只展示最新思考", () => {
    const sessionId = "child-reasoning-session"
    const fake = registerFakeSession(sessionId, {
      messages: [
        { ...messages[0], loop_name: "child-loop" },
        { ...messages[1], loop_name: "child-loop" },
      ],
      agentLoops: {
        "child-loop": {
          toolCallId: "agent-1",
          description: "分析数据",
          status: "running",
        },
      },
    })
    const container = document.createElement("div")
    const root = createRoot(container)

    try {
      act(() => {
        renderChat(root, 
          <AgentLoopBlock
            sessionId={sessionId}
            toolCall={{
              id: "agent-1",
              name: "Agent",
              arguments: JSON.stringify({ description: "分析数据" }),
              status: "pending",
            }}
          />,
        )
      })
      const expandButton = container.querySelector<HTMLButtonElement>(
        "button[aria-expanded='false']",
      )
      expect(expandButton).not.toBeNull()
      act(() => expandButton?.click())

      expect(container.textContent).not.toContain("3 字")
      expect(container.textContent).toContain("5 字")
      expect(container.textContent).not.toContain("正在生成...")
    } finally {
      act(() => root.unmount())
      fake.dispose()
    }
  })
})

describe("AssistantTurnBlock 生成占位", () => {
  it("空流式轮隐藏生成文案并保留可访问状态", () => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="pending-turn"
        sessionId="pending-session"
        messages={[{
          role: "assistant",
          content: "",
          entry_id: "pending-assistant",
          status: "streaming",
        }]}
        isStreaming
      />,
    )

    expect(html).toContain('aria-busy="true"')
    expect(html).not.toContain("正在生成...")
  })

  it("首段流式正文到达后照常渲染", () => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="streaming-text-turn"
        sessionId="streaming-text-session"
        messages={[{
          role: "assistant",
          content: "首段流式正文",
          entry_id: "streaming-text-assistant",
          status: "streaming",
        }]}
        isStreaming
      />,
    )

    expect(html).toContain("首段流式正文")
    expect(html).not.toContain("正在生成...")
  })

  it("仅有被过滤计划工具时仍显示流式正文", () => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="streaming-plan-only"
        sessionId="streaming-plan-only-session"
        isStreaming
        messages={[{
          role: "assistant",
          content: "正在规划",
          entry_id: "streaming-plan-only-message",
          status: "streaming",
          blocks: [
            { type: "text", content: "正在规划" },
            { type: "tool_use", content: "{}", tool_call_id: "plan-only-tool" },
          ],
          tool_calls: [{
            id: "plan-only-tool",
            name: "UpdatePlan",
            arguments: "{}",
            status: "pending",
          }],
        }]}
      />,
    )

    expect(html).toContain("正在规划")
  })
})

describe("AssistantTurnBlock 豆包式执行过程折叠", () => {
  const completedMessages: ChatMessage[] = [
    {
      role: "assistant",
      content: "最终回复仍然可见",
      reasoning: "中间思考应该默认藏起来",
      entry_id: "execution-1",
      status: "completed",
      duration_ms: 376_000,
      tool_calls: [
        {
          id: "tool-1",
          name: "Bash",
          arguments: JSON.stringify({ description: "分析订单数据" }),
          status: "done",
          duration_ms: 100,
        },
      ],
    },
  ]

  it("完成后默认折叠执行过程，但最终回复仍可见", () => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="execution-turn"
        sessionId="execution-session"
        messages={completedMessages}
      />,
    )

    expect(html).toContain("执行完成 6分16秒")
    expect(html).toContain("最终回复仍然可见")
    expect(html).not.toContain("中间思考应该默认藏起来")
    expect(html).not.toContain("执行命令")
    expect(html).toContain('aria-expanded="false"')
  })

  it.each([
    ["compact", false],
    ["detail", true],
  ] as const)("text-before-tool 在 %s 模式只显示一次", (_mode, forceExpanded) => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey={`ordered-${String(forceExpanded)}`}
        sessionId={`ordered-session-${String(forceExpanded)}`}
        forceExpanded={forceExpanded}
        messages={[{
          role: "assistant",
          content: "工具前的说明",
          entry_id: `ordered-message-${String(forceExpanded)}`,
          status: "completed",
          blocks: [
            { type: "text", content: "工具前的说明" },
            { type: "tool_use", content: "{}", tool_call_id: "ordered-tool" },
          ],
          tool_calls: [{
            id: "ordered-tool",
            name: "Bash",
            arguments: "{}",
            status: "done",
          }],
        }]}
      />,
    )

    expect(html.match(/工具前的说明/g)).toHaveLength(1)
    expect(html).toContain(`aria-expanded="${String(forceExpanded)}"`)
  })

  it("compact 模式按 text-tool-text 顺序渲染工具入口", () => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="ordered-interleaved"
        sessionId="ordered-interleaved-session"
        messages={[{
          role: "assistant",
          content: "前置说明后置结论",
          entry_id: "ordered-interleaved-message",
          status: "completed",
          blocks: [
            { type: "text", content: "前置说明" },
            { type: "tool_use", content: "{}", tool_call_id: "ordered-preview" },
            { type: "text", content: "后置结论" },
            {
              type: "tool_ui",
              tool_call_id: "ordered-preview",
              content: { target: "preview", title: "中间报告", resourceHTML: "<p>内容</p>" },
            },
          ],
          tool_calls: [{
            id: "ordered-preview",
            name: "Write",
            arguments: JSON.stringify({ file_path: "/workspace/中间报告.html" }),
            status: "done",
          }],
        }]}
      />,
    )

    expect(html.indexOf("前置说明")).toBeLessThan(
      html.indexOf('title="预览 中间报告.html"'),
    )
    expect(html.indexOf('title="预览 中间报告.html"')).toBeLessThan(
      html.indexOf("后置结论"),
    )
  })

  it("compact 有序 text part 保留结构化附件", () => {
    const structuredContent: ChatMessage["content"] = [
      { type: "text", text: "附件说明" },
      { type: "image_url", image_url: { url: "https://example.com/ordered.png" } },
    ]
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="ordered-structured"
        sessionId="ordered-structured-session"
        messages={[{
          role: "assistant",
          content: structuredContent,
          entry_id: "ordered-structured-message",
          status: "completed",
          blocks: [
            { type: "text", content: structuredContent },
            { type: "tool_use", content: "{}", tool_call_id: "ordered-structured-tool" },
          ],
          tool_calls: [{
            id: "ordered-structured-tool",
            name: "Bash",
            arguments: "{}",
            status: "done",
          }],
        }]}
      />,
    )

    expect(html).toContain('src="https://example.com/ordered.png"')
    expect(html).not.toContain("[object Object]")
  })

  it("纯图片最终回复始终显示在折叠区外", () => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="execution-image-result"
        sessionId="execution-image-result-session"
        messages={[
          {
            role: "assistant",
            content: [{ type: "image_url", image_url: { url: "https://example.com/result.png" } }],
            entry_id: "execution-image-result-1",
            status: "completed",
            tool_calls: [
              {
                id: "execution-image-tool-1",
                name: "Bash",
                arguments: JSON.stringify({ description: "生成结果图片" }),
                status: "done",
              },
            ],
          },
        ]}
      />,
    )

    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('src="https://example.com/result.png"')
  })

  it("纯文件最终回复始终显示在折叠区外", () => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="execution-file-result"
        sessionId="execution-file-result-session"
        messages={[
          {
            role: "assistant",
            content: [{ type: "file", name: "结果报告.pdf", data: "data:application/pdf;base64,AA==" }],
            entry_id: "execution-file-result-1",
            status: "completed",
            tool_calls: [
              {
                id: "execution-file-tool-1",
                name: "Bash",
                arguments: JSON.stringify({ description: "生成结果报告" }),
                status: "done",
              },
            ],
          },
        ]}
      />,
    )

    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('title="结果报告.pdf"')
  })

  it("常规模式只显示行为图标", () => {
    setTestRenderMode("normal")
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="execution-expanded"
        sessionId="execution-session-expanded"
        messages={completedMessages}
        forceExpanded
      />,
    )

    expect(html).not.toContain("已思考")
    expect(html).not.toContain("命令执行：分析订单数据")
    expect(html).toContain('aria-expanded="true"')
  })
  it("常规组件始终使用行为图标，不承担开发者时间线", () => {
    setTestRenderMode("developer")
    try {
      const html = renderChatStatic(
        <AssistantTurnBlock
          turnKey="execution-expanded-developer"
          sessionId="execution-session-expanded-developer"
          messages={completedMessages}
          forceExpanded
        />,
      )
      expect(html).not.toContain("命令执行：分析订单数据")
    } finally {
      setTestRenderMode("normal")
    }
  })

  it("失败详情不显示已思考标签", () => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="execution-message-failed"
        sessionId="execution-message-failed-session"
        messages={[{
          role: "assistant",
          content: "保留的部分回复",
          reasoning: "失败前的执行过程",
          entry_id: "execution-message-failed-1",
          status: "failed",
        }]}
      />,
    )

    expect(html).toContain(">执行完成<")
    expect(html).toContain("生成失败")
    expect(html).toContain('aria-expanded="true"')
    expect(html).not.toContain("已思考")
  })

  it("forceExpanded 优先于普通视图记住的折叠状态", () => {
    const messagesWithError: ChatMessage[] = [
      {
        ...completedMessages[0],
        entry_id: "execution-force-memory-1",
        tool_calls: [{ ...completedMessages[0].tool_calls![0], status: "error" }],
      },
    ]
    const container = document.createElement("div")
    const root = createRoot(container)
    act(() => {
      renderChat(root, 
        <AssistantTurnBlock
          turnKey="execution-force-memory"
          sessionId="execution-force-memory-session"
          messages={messagesWithError}
        />,
      )
    })
    const summary = container.querySelector<HTMLButtonElement>(
      '[data-testid="assistant-execution-summary"]',
    )
    expect(summary?.getAttribute("aria-expanded")).toBe("true")
    act(() => summary?.click())
    expect(summary?.getAttribute("aria-expanded")).toBe("false")
    act(() => root.unmount())

    const fullscreenRoot = createRoot(container)
    try {
      act(() => {
        fullscreenRoot.render(
          <AssistantTurnBlock
            turnKey="execution-force-memory"
            sessionId="execution-force-memory-session"
            messages={messagesWithError}
            forceExpanded
          />,
        )
      })
      expect(
        container
          .querySelector('[data-testid="assistant-execution-summary"]')
          ?.getAttribute("aria-expanded"),
      ).toBe("true")
    } finally {
      act(() => fullscreenRoot.unmount())
    }
  })

  it("工具失败后恢复成功时按普通完成展示，不追加失败后缀", () => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="execution-recovered-error"
        sessionId="execution-recovered-error-session"
        messages={[
          {
            role: "assistant",
            content: "",
            entry_id: "execution-recovered-error-1",
            status: "completed",
            tool_calls: [
              {
                id: "recovered-error-1",
                name: "Bash",
                arguments: "{}",
                status: "error",
              },
            ],
          },
          {
            role: "assistant",
            content: "已换用其他方式完成任务",
            entry_id: "execution-recovered-error-2",
            status: "completed",
          },
        ]}
      />,
    )

    expect(html).toContain(">执行完成<")
    expect(html).not.toContain("部分步骤失败")
    expect(html).not.toContain(">执行失败<")
  })

  it("子消息失败后根轮次恢复成功时按普通完成展示，不追加失败后缀", () => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="execution-message-recovered"
        sessionId="execution-message-recovered-session"
        messages={[
          {
            role: "assistant",
            content: "子智能体执行失败",
            entry_id: "execution-message-recovered-1",
            status: "failed",
          },
          {
            role: "assistant",
            content: "根智能体已改用其他方式完成任务",
            entry_id: "execution-message-recovered-2",
            status: "completed",
            reasoning: "重新规划执行路径",
          },
        ]}
      />,
    )

    expect(html).toContain(">执行完成<")
    expect(html).not.toContain("部分步骤失败")
    expect(html).not.toContain(">执行失败<")
  })

  it("混合异常按最后出现的取消状态显示中断", () => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="execution-error-then-cancelled"
        sessionId="execution-error-then-cancelled-session"
        messages={[
          {
            role: "assistant",
            content: "",
            entry_id: "execution-error-then-cancelled-1",
            status: "completed",
            tool_calls: [
              {
                id: "mixed-error-1",
                name: "Bash",
                arguments: "{}",
                status: "error",
              },
            ],
          },
          {
            role: "assistant",
            content: "正在改用其他方式",
            entry_id: "execution-error-then-cancelled-2",
            status: "completed",
          },
          {
            role: "assistant",
            content: "",
            entry_id: "execution-error-then-cancelled-3",
            status: "completed",
            tool_calls: [
              {
                id: "mixed-cancelled-1",
                name: "Bash",
                arguments: "{}",
                status: "cancelled",
              },
            ],
          },
        ]}
      />,
    )

    expect(html).toContain("执行已中断")
    expect(html).not.toContain("部分步骤失败")
  })

  it("等待输入时问题卡始终显示在折叠区外", () => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="execution-question"
        sessionId="execution-session-question"
        messages={[
          {
            role: "assistant",
            content: "需要确认输出格式",
            entry_id: "execution-question-1",
            status: "paused",
            tool_calls: [
              {
                id: "ask-question-1",
                name: "AskUserQuestion",
                arguments: JSON.stringify({
                  questions: [{ question: "请选择格式", options: [{ label: "PDF" }] }],
                }),
                status: "awaiting_answer",
              },
            ],
          },
        ]}
        sessionStatus="waiting_for_input"
      />,
    )

    expect(html).toContain("等待输入")
    expect(html).toContain("请选择格式")
    expect(html).toContain('aria-expanded="false"')
  })

  it("已回答的历史提问不再显示等待输入", () => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="execution-answered-question"
        sessionId="execution-session-answered-question"
        messages={[
          {
            role: "assistant",
            content: "已按 PDF 格式继续执行",
            entry_id: "execution-answered-question-1",
            status: "paused",
            tool_calls: [
              {
                id: "answered-question-1",
                name: "AskUserQuestion",
                arguments: JSON.stringify({
                  questions: [{ question: "请选择格式", options: [{ label: "PDF" }] }],
                }),
                status: "done",
              },
            ],
          },
        ]}
        sessionStatus="waiting_for_input"
      />,
    )

    expect(html).toContain("执行完成")
    expect(html).not.toContain("等待输入")
  })

  it("内联结果始终显示在折叠区外", () => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="execution-inline-resource"
        sessionId="execution-session-inline-resource"
        messages={[
          {
            role: "assistant",
            content: "",
            entry_id: "execution-inline-resource-1",
            status: "completed",
            blocks: [
              {
                type: "tool_ui",
                tool_call_id: "inline-resource-1",
                content: {
                  target: "inline",
                  height: 320,
                  title: "财务报告",
                  resourceHTML: "<p>报告内容</p>",
                },
              },
            ],
          },
        ]}
      />,
    )

    expect(html).toContain("执行完成")
    expect(html).toContain("财务报告")
    expect(html).toContain('aria-expanded="false"')
  })

  it("默认折叠时仍保留历史 preview 的打开入口", () => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="execution-preview-resource"
        sessionId="execution-session-preview-resource"
        messages={[
          {
            role: "assistant",
            content: "报告已生成",
            entry_id: "execution-preview-resource-1",
            status: "completed",
            tool_calls: [
              {
                id: "preview-resource-1",
                name: "Write",
                arguments: JSON.stringify({
                  description: "生成销售报告",
                  file_path: "/workspace/销售报告.html",
                }),
                status: "done",
              },
              {
                id: "preview-input-1",
                name: "Read",
                arguments: JSON.stringify({ file_path: "/workspace/输入资料.md" }),
                status: "done",
              },
              {
                id: "preview-pending-output-1",
                name: "Write",
                arguments: JSON.stringify({ file_path: "/workspace/未完成报告.html" }),
                status: "pending",
              },
            ],
            blocks: [
              {
                type: "tool_ui",
                tool_call_id: "preview-resource-1",
                content: {
                  target: "preview",
                  height: 720,
                  title: "销售报告",
                  resourceHTML: "<p>报告内容</p>",
                },
              },
            ],
          },
        ]}
      />,
    )

    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('title="打开 销售报告"')
    expect(html).not.toContain('title="预览 销售报告.html"')
    expect(html).not.toContain("输入资料.md")
    expect(html).not.toContain("未完成报告.html")
  })

  it("text-only 最终消息不越过前一条消息的工具入口", () => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="execution-separate-final"
        sessionId="execution-separate-final-session"
        messages={[
          {
            role: "assistant",
            content: "",
            entry_id: "execution-separate-tool",
            status: "completed",
            tool_calls: [{
              id: "separate-preview",
              name: "Write",
              arguments: JSON.stringify({ file_path: "/workspace/销售报告.html" }),
              status: "done",
            }],
            blocks: [{
              type: "tool_ui",
              tool_call_id: "separate-preview",
              content: {
                target: "preview",
                title: "销售报告",
                resourceHTML: "<p>报告内容</p>",
              },
            }],
          },
          {
            role: "assistant",
            content: "最终总结",
            entry_id: "execution-separate-final-message",
            status: "completed",
            blocks: [{ type: "text", content: "最终总结" }],
          },
        ]}
      />,
    )

    expect(html.indexOf('title="打开 销售报告"')).toBeLessThan(html.indexOf("最终总结"))
  })

  it("普通视图默认折叠时不显示固定文件快捷入口", () => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="execution-multi-edit-output"
        sessionId="execution-multi-edit-output-session"
        messages={[
          {
            role: "assistant",
            content: "已批量更新报告",
            entry_id: "execution-multi-edit-output-1",
            status: "completed",
            tool_calls: [
              {
                id: "multi-edit-output-1",
                name: "MultiEdit",
                arguments: JSON.stringify({
                  description: "批量更新销售报告",
                  file_path: "/workspace/销售报告.md",
                  edits: [],
                }),
                status: "done",
              },
            ],
          },
        ]}
      />,
    )

    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain('title="预览 销售报告.md"')
  })

  it("普通工具详情只展示文件名，不展示工作区文件路径", () => {
    const html = renderChatStatic(
      <FileEditRenderer
        toolCall={{
          id: "execution-file-path-hidden-tool-1",
          name: "Write",
          arguments: JSON.stringify({ file_path: "reports/内部报告.md" }),
          result: "已写入 12 字符到 /workspace/reports/内部报告.md\n并前往 /workspace/reports/内部报告.md 查看",
          status: "done",
        }}
      />,
    )

    expect(html).toContain("内部报告.md")
    expect(html).toContain("文件已写入")
    expect(html).not.toContain("/workspace/内部报告.md")
  })

  it("取消的文件编辑不显示成功摘要", () => {
    const html = renderChatStatic(
      <FileEditRenderer
        toolCall={{
          id: "execution-file-edit-cancelled-1",
          name: "MultiEdit",
          arguments: JSON.stringify({ file_path: "/workspace/内部报告.md", edits: [] }),
          result: "Cancelled by user",
          status: "cancelled",
        }}
      />,
    )

    expect(html).not.toContain("文件已更新")
  })

  it("没有目录的具体失败原因原样展示", () => {
    const html = renderChatStatic(
      <FileEditRenderer
        toolCall={{
          id: "execution-file-edit-conflict",
          name: "MultiEdit",
          arguments: "{}",
          result: JSON.stringify({ error: "文件已被修改，请重新读取" }),
          status: "error",
        }}
      />,
    )

    expect(html).toContain("文件已被修改，请重新读取")
    expect(html).not.toContain("文件操作失败")
  })

  it("失败的文件编辑只显示文件名，不展示错误中的工作区路径", () => {
    const html = renderChatStatic(
      <FileEditRenderer
        toolCall={{
          id: "execution-file-edit-error-1",
          name: "Edit",
          arguments: JSON.stringify({ file_path: "/workspace/内部报告.md" }),
          result: JSON.stringify({ error: "文件不存在: /workspace/内部报告.md" }),
          status: "error",
        }}
      />,
    )

    expect(html).toContain("文件不存在: 内部报告.md")
    expect(html).not.toContain("/workspace/")
  })

  it("失败路径含空格时也完整隐藏目录", () => {
    const html = renderChatStatic(
      <FileEditRenderer
        toolCall={{
          id: "execution-file-edit-error-spaces-1",
          name: "Edit",
          arguments: JSON.stringify({ file_path: "Quarterly Reports/内部报告.md" }),
          result: JSON.stringify({ error: "文件不存在: /workspace/Quarterly Reports/内部报告.md" }),
          status: "error",
        }}
      />,
    )

    expect(html).toContain("文件不存在: 内部报告.md")
    expect(html).not.toContain("Quarterly Reports")
    expect(html).not.toContain("/workspace/")
  })

  it("错误中的建议路径与目标文件不同时也不泄露路径", () => {
    const html = renderChatStatic(
      <FileEditRenderer
        toolCall={{
          id: "execution-file-edit-error-suggested-path-1",
          name: "Write",
          arguments: JSON.stringify({ file_path: "/workspace/report.md" }),
          result: JSON.stringify({ error: "请使用路径: /workspace/PLAN.yaml" }),
          status: "error",
        }}
      />,
    )

    expect(html).toContain("请使用路径: PLAN.yaml")
    expect(html).not.toContain("/workspace/PLAN.yaml")
  })

  it("同一行的多个错误路径逐个清理并保留修复指引", () => {
    const html = renderChatStatic(
      <FileEditRenderer
        toolCall={{
          id: "execution-file-edit-error-multiple-paths-1",
          name: "Write",
          arguments: JSON.stringify({ file_path: "/workspace/report.md" }),
          result: JSON.stringify({
            error: "不允许写入: /workspace/report.md。请使用路径: /workspace/PLAN.yaml",
          }),
          status: "error",
        }}
      />,
    )

    expect(html).toContain("不允许写入: report.md。请使用路径: PLAN.yaml")
    expect(html).not.toContain("/workspace/")
  })

  it("Windows UNC 错误路径也不泄露网络共享目录", () => {
    const html = renderChatStatic(
      <FileEditRenderer
        toolCall={{
          id: "execution-file-edit-error-unc-1",
          name: "MultiEdit",
          arguments: JSON.stringify({ file_path: "\\\\server\\share\\报告.md", edits: [] }),
          result: JSON.stringify({ error: "文件不存在: \\\\server\\share\\报告.md" }),
          status: "error",
        }}
      />,
    )

    expect(html).toContain("文件不存在: 报告.md")
    expect(html).not.toContain("server\\share")
  })

  it("规划拒绝中的相对路径也只显示文件名", () => {
    const html = renderChatStatic(
      <FileEditRenderer
        toolCall={{
          id: "execution-file-edit-error-relative-1",
          name: "Write",
          arguments: JSON.stringify({ file_path: "reports/report.md" }),
          result: JSON.stringify({ error: "规划模式不允许写入: reports/report.md" }),
          status: "error",
        }}
      />,
    )

    expect(html).toContain("规划模式不允许写入: report.md")
    expect(html).not.toContain("reports/")
  })

  it("含空格的相对路径整体隐藏目录", () => {
    const html = renderChatStatic(
      <FileEditRenderer
        toolCall={{
          id: "execution-file-edit-error-relative-spaces-1",
          name: "Write",
          arguments: JSON.stringify({ file_path: "Quarterly Reports/report.md" }),
          result: JSON.stringify({ error: "规划模式不允许写入: Quarterly Reports/report.md" }),
          status: "error",
        }}
      />,
    )

    expect(html).toContain("规划模式不允许写入: report.md")
    expect(html).not.toContain("Quarterly Reports")
  })

  it("路径后的底层失败原因仍保留", () => {
    const html = renderChatStatic(
      <FileEditRenderer
        toolCall={{
          id: "execution-file-edit-error-reason-1",
          name: "Edit",
          arguments: JSON.stringify({ file_path: "/workspace/report.md" }),
          result: JSON.stringify({ error: "open /workspace/report.md: permission denied" }),
          status: "error",
        }}
      />,
    )

    expect(html).toContain("open report.md: permission denied")
    expect(html).not.toContain("/workspace/report.md")
  })

  it.each([
    ["/workspace/Makefile", "Makefile"],
    ["C:\\Users\\me\\README", "README"],
    ["/workspace/report.报告", "report.报告"],
  ])("无扩展名或非 ASCII 扩展名路径也会隐藏（%s）", (path, fileName) => {
    const html = renderChatStatic(
      <FileEditRenderer
        toolCall={{
          id: `execution-file-edit-error-name-${fileName}`,
          name: "Edit",
          arguments: JSON.stringify({ file_path: path }),
          result: JSON.stringify({ error: `文件不存在: ${path}: permission denied` }),
          status: "error",
        }}
      />,
    )

    expect(html).toContain(`文件不存在: ${fileName}: permission denied`)
    expect(html).not.toContain(path)
  })

  it("引号包裹的系统错误路径也会隐藏目录", () => {
    const html = renderChatStatic(
      <FileEditRenderer
        toolCall={{
          id: "execution-file-edit-error-quoted-1",
          name: "Edit",
          arguments: JSON.stringify({ file_path: "/workspace/secret/report.md" }),
          result: JSON.stringify({ error: "[Errno 13] Permission denied: '/workspace/secret/report.md'" }),
          status: "error",
        }}
      />,
    )

    expect(html).toContain("[Errno 13] Permission denied: &#x27;report.md&#x27;")
    expect(html).not.toContain("/workspace/secret/report.md")
  })

  it("文件名含引号时仍清理外层引号路径", () => {
    const html = renderChatStatic(
      <FileEditRenderer
        toolCall={{
          id: "execution-file-edit-error-quoted-name-1",
          name: "Edit",
          arguments: JSON.stringify({ file_path: "/workspace/Client's/report.md" }),
          result: JSON.stringify({ error: 'Permission denied: "/workspace/Client\'s/report.md"' }),
          status: "error",
        }}
      />,
    )

    expect(html).toContain("Permission denied: &quot;report.md&quot;")
    expect(html).not.toContain("/workspace/Client")
  })

  it("无外层引号且文件名含引号时也整体清理路径", () => {
    const html = renderChatStatic(
      <FileEditRenderer
        toolCall={{
          id: "execution-file-edit-error-unquoted-name-1",
          name: "Edit",
          arguments: JSON.stringify({ file_path: "/workspace/Client's/report.md" }),
          result: JSON.stringify({ error: "文件不存在: /workspace/Client's/report.md" }),
          status: "error",
        }}
      />,
    )

    expect(html).toContain("文件不存在: report.md")
    expect(html).not.toContain("/workspace/Client")
  })

  it("相对含引号文件名解析成绝对路径时也隐藏目录", () => {
    const html = renderChatStatic(
      <FileEditRenderer
        toolCall={{
          id: "execution-file-edit-error-relative-quoted-name-1",
          name: "Edit",
          arguments: JSON.stringify({ file_path: "Client's report.md" }),
          result: JSON.stringify({ error: "文件不存在: /workspace/Client's report.md" }),
          status: "error",
        }}
      />,
    )

    expect(html).toContain("文件不存在: Client&#x27;s report.md")
    expect(html).not.toContain("/workspace/")
  })

  it("父目录含空格且文件名含引号时整体清理解析路径", () => {
    const html = renderChatStatic(
      <FileEditRenderer
        toolCall={{
          id: "execution-file-edit-error-parent-space-1",
          name: "Edit",
          arguments: JSON.stringify({ file_path: "Client's report.md" }),
          result: JSON.stringify({ error: "文件不存在: /home/user/My Workspace/Client's report.md" }),
          status: "error",
        }}
      />,
    )

    expect(html).toContain("文件不存在: Client&#x27;s report.md")
    expect(html).not.toContain("/home/user/")
    expect(html).not.toContain("My Workspace")
  })

  it("带点目录下的无扩展名文件整体隐藏路径", () => {
    const html = renderChatStatic(
      <FileEditRenderer
        toolCall={{
          id: "execution-file-edit-error-dotted-dir-1",
          name: "Edit",
          arguments: JSON.stringify({ file_path: "/workspace/.config/README" }),
          result: JSON.stringify({ error: "文件不存在: /workspace/.config/README" }),
          status: "error",
        }}
      />,
    )

    expect(html).toContain("文件不存在: README")
    expect(html).not.toContain(".config")
    expect(html).not.toContain("目标文件README")
  })

  it.each([
    ["reports/Makefile", "Makefile"],
    ["Quarterly Reports/README", "README"],
  ])("相对目录下的无扩展名文件整体隐藏路径（%s）", (path, fileName) => {
    const html = renderChatStatic(
      <FileEditRenderer
        toolCall={{
          id: `execution-file-edit-error-relative-no-ext-${fileName}`,
          name: "Edit",
          arguments: JSON.stringify({ file_path: path }),
          result: JSON.stringify({ error: `规划模式不允许写入: ${path}` }),
          status: "error",
        }}
      />,
    )

    expect(html).toContain(`规划模式不允许写入: ${fileName}`)
    expect(html).not.toContain(path)
  })

  it("没有具体原因时展示文件操作失败", () => {
    const html = renderChatStatic(
      <FileEditRenderer toolCall={{ id: "edit-error", name: "Edit", arguments: "{}", status: "error" }} />,
    )

    expect(html).toContain("文件操作失败")
  })

  it("展开子智能体时内联结果仍只渲染一次", () => {
    const sessionId = "execution-child-inline-session"
    const fake = registerFakeSession(sessionId, {
      messages: [
        {
          role: "assistant",
          content: "子智能体已生成报告",
          entry_id: "child-inline-message-1",
          loop_name: "child-inline-loop",
          status: "completed",
          blocks: [
            {
              type: "tool_ui",
              tool_call_id: "child-inline-tool-1",
              content: {
                target: "inline",
                height: 320,
                title: "子智能体报告",
                resourceHTML: "<p>报告内容</p>",
              },
            },
          ],
        },
      ],
      agentLoops: {
        "child-inline-loop": {
          toolCallId: "child-inline-agent-1",
          description: "生成报告",
          status: "done",
        },
      },
    })
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      act(() => {
        renderChat(root, 
          <AssistantTurnBlock
            turnKey="execution-child-inline"
            sessionId={sessionId}
            messages={[
              {
                role: "assistant",
                content: "最终回复",
                entry_id: "child-inline-root-1",
                status: "completed",
                tool_calls: [
                  {
                    id: "child-inline-agent-1",
                    name: "Agent",
                    arguments: JSON.stringify({ description: "生成报告" }),
                    status: "done",
                  },
                ],
              },
            ]}
            forceExpanded
          />,
        )
      })

      expect(container.querySelectorAll('[data-testid="inline-resource"]')).toHaveLength(1)
      expect(container.textContent).toContain("子智能体报告")
    } finally {
      act(() => root.unmount())
      fake.dispose()
    }
  })

  it("子智能体内部用户消息不显示且子结果不冒充最终回复", () => {
    const sessionId = "execution-child-user-session"
    const fake = registerFakeSession(sessionId, {
      messages: [
        {
          role: "user",
          content: "内部委派提示",
          entry_id: "child-user-prompt-1",
          loop_name: "child-user-loop",
          timestamp: "2026-08-21T10:00:00.000Z",
        },
        {
          role: "assistant",
          content: "子智能体分析过程",
          entry_id: "child-user-assistant-1",
          loop_name: "child-user-loop",
          timestamp: "2026-08-21T10:03:00.000Z",
          status: "completed",
        },
        {
          role: "user",
          content: "内部用户回答",
          entry_id: "child-user-answer-1",
          loop_name: "child-user-loop",
          timestamp: "2026-08-21T10:04:00.000Z",
        },
      ],
      agentLoops: {
        "child-user-loop": {
          toolCallId: "child-user-agent-1",
          description: "分析任务",
          status: "done",
        },
      },
    })
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      act(() => {
        renderChat(root, 
          <AssistantTurnBlock
            turnKey="execution-child-user"
            sessionId={sessionId}
            messages={[
              {
                role: "assistant",
                content: "根智能体最终回复",
                entry_id: "child-user-root-1",
                timestamp: "2026-08-21T10:02:00.000Z",
                status: "completed",
                tool_calls: [
                  {
                    id: "child-user-agent-1",
                    name: "Agent",
                    arguments: JSON.stringify({ description: "分析任务" }),
                    status: "done",
                  },
                ],
              },
            ]}
            forceExpanded
          />,
        )
      })

      expect(container.textContent).toContain("子智能体分析过程")
      expect(container.textContent).toContain("根智能体最终回复")
      expect(container.textContent).not.toContain("内部委派提示")
      expect(container.textContent).not.toContain("内部用户回答")

      const summary = container.querySelector<HTMLButtonElement>(
        '[data-testid="assistant-execution-summary"]',
      )
      act(() => summary?.click())
      expect(summary?.getAttribute("aria-expanded")).toBe("false")
      expect(container.textContent).toContain("根智能体最终回复")
      expect(container.textContent).not.toContain("子智能体分析过程")
    } finally {
      act(() => root.unmount())
      fake.dispose()
    }
  })

  it("子智能体失败时根轮次默认展开失败详情", () => {
    const sessionId = "execution-child-failed-session"
    const fake = registerFakeSession(sessionId, {
      messages: [
        {
          role: "assistant",
          content: "子智能体执行失败",
          entry_id: "child-failed-message-1",
          loop_name: "child-failed-loop",
          status: "failed",
        },
      ],
      agentLoops: {
        "child-failed-loop": {
          toolCallId: "child-failed-agent-1",
          description: "分析任务",
          status: "error",
        },
      },
    })
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      act(() => {
        renderChat(root, 
          <AssistantTurnBlock
            turnKey="execution-child-failed"
            sessionId={sessionId}
            messages={[
              {
                role: "assistant",
                content: "",
                entry_id: "child-failed-root-1",
                status: "completed",
                tool_calls: [
                  {
                    id: "child-failed-agent-1",
                    name: "Agent",
                    arguments: JSON.stringify({ description: "分析任务" }),
                    status: "done",
                  },
                ],
              },
            ]}
          />,
        )
      })

      expect(container.textContent).toContain("执行完成")
      expect(
        container
          .querySelector('[data-testid="assistant-execution-summary"]')
          ?.getAttribute("aria-expanded"),
      ).toBe("true")
      expect(container.textContent).toContain("子智能体执行失败")
    } finally {
      act(() => root.unmount())
      fake.dispose()
    }
  })

  it("点击摘要展开后显示图标而非固定工具文字", () => {
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      act(() => {
        renderChat(root, 
          <AssistantTurnBlock
            turnKey="execution-click"
            sessionId="execution-session-click"
            messages={completedMessages}
          />,
        )
      })
      const summary = container.querySelector<HTMLButtonElement>(
        '[data-testid="assistant-execution-summary"]',
      )
      expect(summary?.getAttribute("aria-expanded")).toBe("false")
      act(() => summary?.click())
      expect(summary?.getAttribute("aria-expanded")).toBe("true")
      expect(container.textContent).not.toContain("已思考")
      expect(container.textContent).not.toContain("命令执行：分析订单数据")
    } finally {
      act(() => root.unmount())
    }
  })

  it("仅有工具的流式消息不渲染占据列表间距的空正文", () => {
    const container = document.createElement("div")
    container.innerHTML = renderChatStatic(
      <AssistantTurnBlock
        turnKey="tool-only-spacing"
        sessionId="tool-only-spacing"
        messages={[{ ...completedMessages[0], content: "", reasoning: undefined, status: "streaming" }]}
        isStreaming
        customization={{ components: { ToolCall: () => <div data-testid="spacing-tool">工具</div> } }}
      />,
    )
    const toolList = container.querySelector('[data-testid="spacing-tool"]')?.parentElement
    expect(toolList).not.toBeNull()
    expect(toolList?.parentElement?.children.length).toBe(1)
  })

  it("固定流程调用只由流程块渲染，不交给自定义工具组件", () => {
    const seen: string[] = []
    renderChatStatic(
      <AssistantTurnBlock
        turnKey="flow-custom-tool"
        sessionId="flow-custom-tool"
        messages={[{
          ...completedMessages[0],
          content: "",
          reasoning: undefined,
          status: "streaming",
          tool_calls: [
            { id: "wf-1", name: "workflow:run", arguments: '{"skill_id":"org/x"}', status: "pending" },
            { id: "sh-1", name: "Bash", arguments: '{"command":"ls"}', status: "pending" },
          ],
        }]}
        isStreaming
        customization={{
          components: {
            ToolCall: ({ toolCall }: { toolCall: { name: string } }) => {
              seen.push(toolCall.name)
              return <div>工具</div>
            },
          },
        }}
      />,
    )
    expect(seen).toContain("Bash")
    expect(seen).not.toContain("workflow:run")
  })

  it("运行中显示进行中和已用时，不冒充执行完成", () => {
    const html = renderChatStatic(
      <AssistantTurnBlock
        turnKey="execution-running"
        sessionId="execution-session-running"
        messages={[{ ...completedMessages[0], entry_id: "execution-running-1", status: "streaming" }]}
        isStreaming
      />,
    )

    expect(html).toContain("正在执行")
    expect(html).not.toContain("执行完成")
    expect(html).toContain('aria-expanded="true"')
  })

  it("运行中展开后显示行为图标，不显示固定工具文字", () => {
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      act(() => {
        renderChat(root, 
          <AssistantTurnBlock
            turnKey="execution-running-toggle"
            sessionId="execution-session-running-toggle"
            messages={[{ ...completedMessages[0], entry_id: "execution-running-toggle-1", status: "streaming" }]}
            isStreaming
          />,
        )
      })
      const summary = container.querySelector<HTMLButtonElement>(
        '[data-testid="assistant-execution-summary"]',
      )
      expect(summary?.getAttribute("aria-expanded")).toBe("true")
      expect(container.textContent).not.toContain("命令执行：分析订单数据")
      expect(container.textContent).toContain("最终回复仍然可见")
    } finally {
      act(() => root.unmount())
    }
  })

  it("直连模型的本地消息保持实时计时，Blade 会话不退回本机时间", () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-14T10:00:10Z"))
    const messages: ChatMessage[] = [{ role: "assistant", content: "", reasoning: "处理中", timestamp: "2026-10-14T10:00:00Z", status: "streaming" }]
    try {
      const local = renderChatStatic(<AssistantTurnBlock turnKey="local-clock" sessionId="" messages={messages} isStreaming />)
      expect(local).toContain("正在执行 10秒")
      const server = renderChatStatic(<AssistantTurnBlock turnKey="server-clock" sessionId="blade-clock" messages={messages} isStreaming />)
      expect(server).not.toContain("正在执行 10秒")
    } finally {
      vi.restoreAllMocks()
    }
  })

  it("运行计时只减服务器起点，没有服务器时间时不使用浏览器时钟", () => {
    const messages: ChatMessage[] = [{ role: "assistant", content: "", timestamp: "2026-10-14T10:00:00Z", duration_ms: 10_000 }]
    expect(getExecutionDurationMs({ messages, isStreaming: true })).toBe(10_000)
    expect(getExecutionDurationMs({ messages, isStreaming: true, now: Date.parse("2026-10-14T10:00:11Z") })).toBe(11_000)
  })

  it("用消息的真实 duration_ms 累加执行耗时", () => {
    expect(
      getExecutionDurationMs({
        messages: completedMessages,
        isStreaming: false,
      }),
    ).toBe(376_000)
    expect(formatExecutionDuration(376_000)).toBe("6分16秒")
    expect(
      defaultTurnDisplayMode({
        forceExpanded: false,
        hasActionableToolCall: false,
        isStreaming: false,
      }),
    ).toBe("compact")
    expect(
      defaultTurnDisplayMode({
        forceExpanded: false,
        hasActionableToolCall: false,
        isStreaming: true,
      }),
    ).toBe("detail")
  })

  it("根轮次耗时不重复累计子智能体耗时", () => {
    const sessionId = "execution-agent-duration-session"
    const fake = registerFakeSession(sessionId, {
      messages: [
        {
          role: "assistant",
          content: "子智能体结果",
          entry_id: "child-duration-1",
          loop_name: "child-duration-loop",
          status: "completed",
          duration_ms: 20_000,
        },
      ],
      agentLoops: {
        "child-duration-loop": {
          toolCallId: "agent-duration-1",
          description: "子智能体",
          status: "done",
        },
      },
    })
    try {
      const html = renderChatStatic(
        <AssistantTurnBlock
          turnKey="execution-agent-duration"
          sessionId={sessionId}
          messages={[
            {
              role: "assistant",
              content: "最终回复",
              entry_id: "root-duration-1",
              status: "completed",
              duration_ms: 10_000,
              tool_calls: [
                {
                  id: "agent-duration-1",
                  name: "Agent",
                  arguments: JSON.stringify({ description: "子智能体" }),
                  status: "done",
                },
              ],
            },
          ]}
        />,
      )

      expect(html).toContain("执行完成 10秒")
      expect(html).not.toContain("执行完成 30秒")
    } finally {
      fake.dispose()
    }
  })
})


const render = (ui: Parameters<typeof rtlRender>[0]) => rtlRender(ui, { wrapper: ChatTestProviders })

describe("AssistantTurnBlock 流式思考", () => {
  const messages = [
    reasoningMessage("assistant-1", "旧思考", "completed"),
    reasoningMessage("assistant-2", "最后的思考", "streaming"),
  ]

  it("流式中默认展开且只展示最新思考", () => {
    render(<AssistantTurnBlock
        turnKey="turn-1" messages={messages} sessionId="stream-reasoning" isStreaming />)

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
    render(<AssistantTurnBlock
        turnKey="turn-2" messages={completedMessages} sessionId="completed-reasoning" />)

    fireEvent.click(screen.getByTestId("assistant-execution-summary"))
    expect(screen.queryByRole("button", { name: "已思考" })).toBeNull()
  })
})

describe("AssistantTurnBlock 生成占位", () => {
  it("展示自动注入的记忆引用", () => {
    render(
      <AssistantTurnBlock
        turnKey="turn-3"
        sessionId="session-3"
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
    render(<AssistantTurnBlock
        turnKey="turn-6" messages={messages} sessionId="sdk-session" />)

    const summary = screen.getByTestId("assistant-execution-summary")
    expect(summary.textContent).toContain("执行完成 6分16秒")
    expect(summary.getAttribute("aria-expanded")).toBe("false")
    expect(screen.getByText("最终回复")).toBeTruthy()
    expect(screen.queryByRole("button", { name: /思考过程/ })).toBeNull()

    fireEvent.click(summary)
    expect(summary.getAttribute("aria-expanded")).toBe("true")
    expect(screen.queryByRole("button", { name: "已思考" })).toBeNull()
    expect(screen.queryByText("命令执行：分析订单数据")).toBeNull()
    expect(screen.queryByText("文件：/workspace/销售报告.md")).toBeNull()
    const agentToggle = screen.getByText("收集竞品信息").closest("button")!
    expect(agentToggle.getAttribute("aria-expanded")).toBe("false")
    fireEvent.click(agentToggle)
    expect(agentToggle.getAttribute("aria-expanded")).toBe("true")
    expect(screen.getByText("已完成竞品收集")).toBeTruthy()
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
    render(<AssistantTurnBlock
        turnKey="turn-7" messages={[orderedMessage]} sessionId="sdk-ordered-session" />)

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
    render(<AssistantTurnBlock
        turnKey="turn-8" messages={[message]} sessionId="sdk-interleaved-session" />)
    fireEvent.click(screen.getByTestId("assistant-execution-summary"))

    const before = screen.getByText("前置说明")
    const tool = document.querySelector('[part="tool-row"]')!
    const after = screen.getByText("后置结论")
    expect(before.compareDocumentPosition(tool) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(tool.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("有序 text part 保留结构化附件", () => {
    const structuredContent: ChatMessage["content"] = [
      { type: "text", text: "附件说明" },
      { type: "image_url", image_url: { url: "https://example.com/ordered.png" } },
    ]
    render(<AssistantTurnBlock
        turnKey="turn-9" messages={[{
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
        turnKey="turn-10"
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

  it("自定义工具的业务展示名只显示一次", () => {
    render(
      <AssistantTurnBlock
        turnKey="turn-11"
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
    const rows = document.querySelectorAll('[part="tool-row"]')
    expect(rows).toHaveLength(1)
    expect(rows[0].textContent?.match(/查询订单/g)).toHaveLength(1)
  })

  it("流式过程中可展开也可真实收起", () => {
    render(
      <AssistantTurnBlock
        turnKey="turn-14"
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

  it("流式工具失败后仍自动展开执行过程", () => {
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
        turnKey="turn-15"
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
        turnKey="turn-16"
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
    expect(summary.textContent).toContain("执行完成")
    expect(summary.getAttribute("aria-expanded")).toBe("true")
  })

  it("非文本最终回复在异常恢复后常驻折叠区外", () => {
    render(
      <AssistantTurnBlock
        turnKey="turn-18"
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
    expect(summary.textContent).toBe("执行完成")
    expect(summary.getAttribute("aria-expanded")).toBe("true")
    expect(screen.getByAltText("消息附件")).toBeTruthy()
    expect(screen.getByTitle("结果报告.pdf")).toBeTruthy()
  })
})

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
        turnKey="turn-21"
        messages={questionTurn}
        sessionId="sdk-dispatch-1"
        sessionStatus="waiting_for_input"
        customization={{ renderers: { toolCall, askUserQuestion } }}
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
        turnKey="turn-22"
        messages={questionTurn}
        sessionId="sdk-dispatch-2"
        sessionStatus="waiting_for_input"
        customization={{ renderers: { toolCall } }}
      />,
    )

    expect(screen.getByTestId("generic-tool")).toBeTruthy()
    expect(toolCall).toHaveBeenCalledWith(expect.objectContaining({ name: "AskUserQuestion" }))
  })

  it("失败的提问仍交给 SDK 自定义渲染器", () => {
    const failedQuestionTurn: ChatMessage[] = [{
      ...questionTurn[0]!,
      tool_calls: questionTurn[0]!.tool_calls!.map((toolCall) => ({
        ...toolCall,
        status: "error",
        result: JSON.stringify({ error: "提问工具执行失败" }),
      })),
    }]
    const askUserQuestion = vi.fn(() => <div data-testid="failed-ask-renderer" />)
    const toolCall = vi.fn(() => <div data-testid="failed-tool-renderer" />)

    const view = render(
      <AssistantTurnBlock
        turnKey="turn-failed-ask"
        messages={failedQuestionTurn}
        sessionId="sdk-dispatch-failed"
        sessionStatus="completed"
        customization={{ renderers: { askUserQuestion, toolCall } }}
      />,
    )
    expect(screen.getByTestId("failed-ask-renderer")).toBeTruthy()
    expect(toolCall).not.toHaveBeenCalled()

    view.rerender(
      <AssistantTurnBlock
        turnKey="turn-failed-ask"
        messages={failedQuestionTurn}
        sessionId="sdk-dispatch-failed"
        sessionStatus="completed"
        customization={{ renderers: { toolCall } }}
      />,
    )
    expect(screen.getByTestId("failed-tool-renderer")).toBeTruthy()
  })
})

describe("按同一根执行显示整轮耗时", () => {
  const startedAt = "2026-11-26T10:00:00Z"
  const active = { run_id: "slow", scope: "chat", loop_id: "root", started_at: startedAt, status: "incomplete" } as const
  const model: ChatMessage = { role: "assistant", content: "完成", reasoning: "思考", duration_ms: 1600, chat_run: active }

  it("模型和工具之间的等待计入该轮，追加输入拆开的回复块采用同一终态", () => {
    expect(getExecutionDurationMs({ messages: [model], isStreaming: true, now: Date.parse(startedAt) + 6900 })).toBe(6900)
    expect(renderChatStatic(<AssistantTurnBlock sessionId="" turnKey="before-supplement" messages={[model]} />)).toContain("本轮仍在执行")
    const slow: ChatMessage = { ...model, chat_run: { ...active, status: "completed", duration_ms: 7926 } }
    const fast: ChatMessage = { ...model, chat_run: { ...active, run_id: "fast", status: "completed", duration_ms: 1204 } }
    for (const messages of [[slow], [slow, slow], [fast]]) {
      expect(getExecutionDurationMs({ messages, isStreaming: false })).toBe(messages[0].chat_run?.duration_ms)
    }
    expect(renderChatStatic(<AssistantTurnBlock sessionId="" turnKey="slow" messages={[slow]} />)).toContain("执行完成 8秒")
  })

  it("中断后显示本次停止时的持久耗时", () => {
    const stopped: ChatMessage = { ...model, chat_run: { ...active, status: "cancelled", duration_ms: 5798 } }
    expect(renderChatStatic(<AssistantTurnBlock sessionId="" turnKey="stop" messages={[stopped]} />)).toContain("执行已中断 6秒")
  })
})

it.each([
  ["cancelled", "执行已中断 12秒"],
  ["failed", "执行失败 12秒"],
] as const)("系统提示保留根执行的 %s 状态和耗时", (status, label) => {
  const messages: ChatMessage[] = [
    { role: "assistant", content: "调用工具", reasoning: "思考", chat_run: {
      run_id: "r", scope: "chat", loop_id: "root", status, duration_ms: 12000,
    } },
    { role: "assistant", content: "运行进程已退出" },
  ]
  const html = renderChatStatic(<AssistantTurnBlock sessionId="" turnKey="r" messages={messages} />)
  expect(html).toContain(label)
  expect(html).toContain("运行进程已退出")
})
