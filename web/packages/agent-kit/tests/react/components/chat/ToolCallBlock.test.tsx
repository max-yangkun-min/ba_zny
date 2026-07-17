import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { ToolCallBlock } from "../../../../src/react/components/chat/./ToolCallBlock"

function renderToolCall(element: ReactNode): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>{element}</QueryClientProvider>,
  )
}

describe("ToolCallBlock", () => {
  it("renders ask-user card for awaiting_answer tool calls", () => {
    const html = renderToolCall(
      <ToolCallBlock
        toolCall={{
          id: "ask-1",
          name: "AskUserQuestion",
          arguments: '{"questions":[{"question":"订单编号是什么？","options":[{"label":"A-001","description":"订单 A"}]}]}',
          result:
            '{"questions":[{"question":"订单编号是什么？","options":[{"label":"A-001","description":"订单 A"}]}],"source_loop":{"loop_name":"agent:child","description":"检查订单"}}',
          status: "awaiting_answer",
        }}
        sessionId="session-1"
        sessionStatus="waiting_for_input"
        onAnswer={vi.fn()}
      />,
    )

    expect(html).toContain("订单编号是什么？")
    expect(html).toContain("请先选择一个选项")
    expect(html).toContain("等待你的回答")
  })

  it("keeps ask-user content visible before the answer callback is ready", () => {
    const html = renderToolCall(
      <ToolCallBlock
        toolCall={{
          id: "ask-syncing",
          name: "AskUserQuestion",
          arguments:
            '{"questions":[{"question":"选择项目类型","options":[{"label":"巡检","description":"巡检工单"}]}]}',
          status: "awaiting_answer",
        }}
        sessionId="session-1"
        sessionStatus="running"
      />,
    )

    expect(html).toContain("选择项目类型")
    expect(html).toContain("巡检工单")
  })

  it("keeps streamed ask-user arguments in a preparing state until the JSON is complete", () => {
    const html = renderToolCall(
      <ToolCallBlock
        toolCall={{
          id: "ask-streaming",
          name: "AskUserQuestion",
          arguments:
            '{"questions":[{"question":"选择项目类型","options":[{"label":"巡检","description":"巡检工单',
          status: "pending",
        }}
        sessionId="session-1"
        sessionStatus="running"
      />,
    )

    expect(html).toContain("正在准备问题")
    expect(html).not.toContain("选择题内容暂时无法显示")
  })

  it("renders a diagnostic card for incompatible ask-user payloads", () => {
    const html = renderToolCall(
      <ToolCallBlock
        toolCall={{
          id: "ask-broken",
          name: "AskUserQuestion",
          arguments: '{"questions":[{"question":"缺少选项"}]}',
          status: "awaiting_answer",
        }}
        sessionId="session-1"
        sessionStatus="waiting_for_input"
      />,
    )

    expect(html).toContain("选择题内容暂时无法显示")
    expect(html).toContain("ask-broken")
  })

  it("renders an accurate failure message for rejected ask-user payloads", () => {
    const html = renderToolCall(
      <ToolCallBlock
        toolCall={{
          id: "ask-error",
          name: "AskUserQuestion",
          arguments: JSON.stringify({ questions: "not an array" }),
          result: JSON.stringify({ error: "questions 必须是数组" }),
          status: "error",
        }}
        sessionId="session-1"
        sessionStatus="completed"
      />,
    )

    expect(html).toContain("这次提问未能生成")
    expect(html).toContain("当前没有等待你回答")
    expect(html).not.toContain("版本不兼容")
  })

  it("renders read skill display name for completed tool calls", () => {
    const html = renderToolCall(
      <ToolCallBlock
        toolCall={{
          id: "read-skill-1",
          name: "ReadSkill",
          arguments: '{"skill":"通用作战筹划"}',
          status: "done",
        }}
      />,
    )

    expect(html).toContain("读取技能「通用作战筹划」")
  })

  it("auto-expands pending Write calls so streamed file content is visible", () => {
    const html = renderToolCall(
      <ToolCallBlock
        toolCall={{
          id: "write-1",
          name: "Write",
          arguments: JSON.stringify({
            description: "写入示例文件",
            file_path: "./stream_probe.py",
            content: "print('streaming line 1')\nprint('streaming line 2')",
          }),
          status: "pending",
        }}
        sessionId="session-1"
      />,
    )

    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain("stream_probe.py")
    expect(html).toContain("streaming line 1")
  })

  it("renders partial Write arguments before the streamed JSON closes", () => {
    const html = renderToolCall(
      <ToolCallBlock
        toolCall={{
          id: "write-partial-1",
          name: "Write",
          arguments:
            `{"description":"写入示例文件","file_path":"./stream_probe.py","content":"print('streaming line 1')\\nprint('streaming`,
          status: "pending",
        }}
        sessionId="session-1"
      />,
    )

    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain("stream_probe.py")
    expect(html).toContain("streaming line 1")
  })
})
