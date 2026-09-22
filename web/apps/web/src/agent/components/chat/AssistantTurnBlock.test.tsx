// @vitest-environment jsdom

import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import type { ChatMessage } from "../../schemas/message"
import { useChatStore } from "../../stores/chat-store"
import { useRenderModeStore } from "../../../stores/render-mode-store"
import { AgentLoopBlock } from "./AgentLoopBlock"
import { FileEditRenderer } from "./tool-renderers/FileEditRenderer"
import {
  AssistantTurnBlock,
  defaultTurnDisplayMode,
  formatExecutionDuration,
  getExecutionDurationMs,
} from "./AssistantTurnBlock"

vi.mock("../markdown/MarkdownContent", () => ({
  MarkdownContent: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

vi.mock("./ResourceIframe", () => ({
  ResourceIframe: ({ ui }: { ui: { title?: string } }) => (
    <div data-testid="inline-resource">{ui.title ?? "内联结果"}</div>
  ),
}))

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
    const html = renderToStaticMarkup(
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
    // 正文通常比思考过程晚播完很多：isStreaming 这个 turn 级别的信号可能因为
    // 正文的打字机节流还没追平而继续保持 true 好一阵子，但思考过程自己已经
    // 播完了。isReasoningRevealing 就是给这种情况用的独立信号，"正在思考"/
    // "已思考" 只该看它，不该被广义的 isStreaming 拖着。
    const html = renderToStaticMarkup(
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
    const html = renderToStaticMarkup(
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
    const html = renderToStaticMarkup(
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
    act(() => {
      useChatStore.setState({
        messages: {
          [sessionId]: [
            { ...messages[0], loop_name: "child-loop" },
            { ...messages[1], loop_name: "child-loop" },
          ],
        },
        agentLoops: {
          [sessionId]: {
            "child-loop": {
              toolCallId: "agent-1",
              description: "分析数据",
              status: "running",
            },
          },
        },
      })
    })
    const container = document.createElement("div")
    const root = createRoot(container)

    try {
      act(() => {
        root.render(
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
      useChatStore.setState({ messages: {}, agentLoops: {} })
    }
  })
})

describe("AssistantTurnBlock 生成占位", () => {
  it("空流式轮隐藏生成文案并保留可访问状态", () => {
    const html = renderToStaticMarkup(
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
    const html = renderToStaticMarkup(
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
    const html = renderToStaticMarkup(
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
    const html = renderToStaticMarkup(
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
    const html = renderToStaticMarkup(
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
    const html = renderToStaticMarkup(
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
    const html = renderToStaticMarkup(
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
    const html = renderToStaticMarkup(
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
    const html = renderToStaticMarkup(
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
    act(() => useRenderModeStore.getState().setRenderMode("normal"))
    const html = renderToStaticMarkup(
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
    act(() => useRenderModeStore.getState().setRenderMode("developer"))
    try {
      const html = renderToStaticMarkup(
        <AssistantTurnBlock
          turnKey="execution-expanded-developer"
          sessionId="execution-session-expanded-developer"
          messages={completedMessages}
          forceExpanded
        />,
      )
      expect(html).not.toContain("已思考")
      expect(html).not.toContain("命令执行：分析订单数据")
    } finally {
      act(() => useRenderModeStore.getState().setRenderMode("normal"))
    }
  })

  it("失败详情不显示已思考标签", () => {
    const html = renderToStaticMarkup(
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
      root.render(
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
    const html = renderToStaticMarkup(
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
    const html = renderToStaticMarkup(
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
    const html = renderToStaticMarkup(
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
    const html = renderToStaticMarkup(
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
    const html = renderToStaticMarkup(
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
    const html = renderToStaticMarkup(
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
    const html = renderToStaticMarkup(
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
    const html = renderToStaticMarkup(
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
    const html = renderToStaticMarkup(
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
    const html = renderToStaticMarkup(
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
    const html = renderToStaticMarkup(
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

  it("失败的文件编辑只显示文件名，不展示错误中的工作区路径", () => {
    const html = renderToStaticMarkup(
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

    expect(html).toContain("文件操作失败")
    expect(html).not.toContain("/workspace/内部报告.md")
  })

  it("失败路径含空格时也完整隐藏目录", () => {
    const html = renderToStaticMarkup(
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

    expect(html).toContain("文件操作失败")
    expect(html).not.toContain("Quarterly Reports")
    expect(html).not.toContain("/workspace/")
  })

  it("错误中的建议路径与目标文件不同时也不泄露路径", () => {
    const html = renderToStaticMarkup(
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

    expect(html).toContain("文件操作失败")
    expect(html).not.toContain("/workspace/PLAN.yaml")
  })

  it("同一行的多个错误路径逐个清理并保留修复指引", () => {
    const html = renderToStaticMarkup(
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

    expect(html).toContain("文件操作失败")
    expect(html).not.toContain("/workspace/")
  })

  it("Windows UNC 错误路径也不泄露网络共享目录", () => {
    const html = renderToStaticMarkup(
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

    expect(html).toContain("文件操作失败")
    expect(html).not.toContain("server\\share")
  })

  it("规划拒绝中的相对路径也只显示文件名", () => {
    const html = renderToStaticMarkup(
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

    expect(html).toContain("文件操作失败")
    expect(html).not.toContain("reports/")
  })

  it("含空格的相对路径整体隐藏目录", () => {
    const html = renderToStaticMarkup(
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

    expect(html).toContain("文件操作失败")
    expect(html).not.toContain("Quarterly Reports")
  })

  it("路径后的底层失败原因仍保留", () => {
    const html = renderToStaticMarkup(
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

    expect(html).toContain("文件操作失败")
    expect(html).not.toContain("/workspace/report.md")
  })

  it.each([
    ["/workspace/Makefile", "Makefile"],
    ["C:\\Users\\me\\README", "README"],
    ["/workspace/report.报告", "report.报告"],
  ])("无扩展名或非 ASCII 扩展名路径也会隐藏（%s）", (path, fileName) => {
    const html = renderToStaticMarkup(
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

    expect(html).toContain("文件操作失败")
    expect(html).not.toContain(path)
  })

  it("引号包裹的系统错误路径也会隐藏目录", () => {
    const html = renderToStaticMarkup(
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

    expect(html).toContain("文件操作失败")
    expect(html).not.toContain("/workspace/secret/report.md")
  })

  it("文件名含引号时仍清理外层引号路径", () => {
    const html = renderToStaticMarkup(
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

    expect(html).toContain("文件操作失败")
    expect(html).not.toContain("/workspace/Client")
  })

  it("无外层引号且文件名含引号时也整体清理路径", () => {
    const html = renderToStaticMarkup(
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

    expect(html).toContain("文件操作失败")
    expect(html).not.toContain("/workspace/Client")
  })

  it("相对含引号文件名解析成绝对路径时也隐藏目录", () => {
    const html = renderToStaticMarkup(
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

    expect(html).toContain("文件操作失败")
    expect(html).not.toContain("/workspace/")
  })

  it("父目录含空格且文件名含引号时整体清理解析路径", () => {
    const html = renderToStaticMarkup(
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

    expect(html).toContain("文件操作失败")
    expect(html).not.toContain("/home/user/")
    expect(html).not.toContain("My Workspace")
  })

  it("带点目录下的无扩展名文件整体隐藏路径", () => {
    const html = renderToStaticMarkup(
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

    expect(html).toContain("文件操作失败")
    expect(html).not.toContain(".config")
    expect(html).not.toContain("目标文件README")
  })

  it.each([
    ["reports/Makefile", "Makefile"],
    ["Quarterly Reports/README", "README"],
  ])("相对目录下的无扩展名文件整体隐藏路径（%s）", (path, fileName) => {
    const html = renderToStaticMarkup(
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

    expect(html).toContain("文件操作失败")
    expect(html).not.toContain(path)
  })

  it("展开子智能体时内联结果仍只渲染一次", () => {
    const sessionId = "execution-child-inline-session"
    act(() => {
      useChatStore.setState({
        messages: {
          [sessionId]: [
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
        },
        agentLoops: {
          [sessionId]: {
            "child-inline-loop": {
              toolCallId: "child-inline-agent-1",
              description: "生成报告",
              status: "done",
            },
          },
        },
      })
    })
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      act(() => {
        root.render(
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
      useChatStore.setState({ messages: {}, agentLoops: {} })
    }
  })

  it("子智能体内部用户消息不显示且子结果不冒充最终回复", () => {
    const sessionId = "execution-child-user-session"
    act(() => {
      useChatStore.setState({
        messages: {
          [sessionId]: [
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
        },
        agentLoops: {
          [sessionId]: {
            "child-user-loop": {
              toolCallId: "child-user-agent-1",
              description: "分析任务",
              status: "done",
            },
          },
        },
      })
    })
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      act(() => {
        root.render(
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
      useChatStore.setState({ messages: {}, agentLoops: {} })
    }
  })

  it("子智能体失败时根轮次默认展开失败详情", () => {
    const sessionId = "execution-child-failed-session"
    act(() => {
      useChatStore.setState({
        messages: {
          [sessionId]: [
            {
              role: "assistant",
              content: "子智能体执行失败",
              entry_id: "child-failed-message-1",
              loop_name: "child-failed-loop",
              status: "failed",
            },
          ],
        },
        agentLoops: {
          [sessionId]: {
            "child-failed-loop": {
              toolCallId: "child-failed-agent-1",
              description: "分析任务",
              status: "error",
            },
          },
        },
      })
    })
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      act(() => {
        root.render(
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
      useChatStore.setState({ messages: {}, agentLoops: {} })
    }
  })

  it("点击摘要展开后显示图标而非固定工具文字", () => {
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      act(() => {
        root.render(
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
    container.innerHTML = renderToStaticMarkup(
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

  it("运行中显示进行中和已用时，不冒充执行完成", () => {
    const html = renderToStaticMarkup(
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
        root.render(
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
    act(() => {
      useChatStore.setState({
        messages: {
          [sessionId]: [
            {
              role: "assistant",
              content: "子智能体结果",
              entry_id: "child-duration-1",
              loop_name: "child-duration-loop",
              status: "completed",
              duration_ms: 20_000,
            },
          ],
        },
        agentLoops: {
          [sessionId]: {
            "child-duration-loop": {
              toolCallId: "agent-duration-1",
              description: "子智能体",
              status: "done",
            },
          },
        },
      })
    })
    try {
      const html = renderToStaticMarkup(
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
      useChatStore.setState({ messages: {}, agentLoops: {} })
    }
  })
})
