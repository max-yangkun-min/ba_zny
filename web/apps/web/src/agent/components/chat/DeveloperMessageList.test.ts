// @vitest-environment jsdom

import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { contextProjectionData } from "@blade-hq/agent-client"
import type { TurnProjection } from "../../schemas/projection"
import { DeveloperMessageList, formatDeveloperContent, getDeveloperBlockLabel } from "./DeveloperMessageList"

vi.hoisted(() => {
  const testGlobal = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  testGlobal.IS_REACT_ACT_ENVIRONMENT = true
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

vi.mock("../markdown/MarkdownContent", () => ({
  MarkdownContent: ({ children }: { children: unknown }) => children,
}))

vi.mock("./UserMessageBubble", () => ({
  UserMessageBubble: ({ message }: { message: { content: string } }) => createElement("div", { "data-testid": "user-bubble" }, message.content),
}))

vi.mock("../../api/payload-logs", () => ({
  listPayloads: vi.fn().mockResolvedValue([]),
  getPayload: vi.fn(),
}))


function turn(overrides: Partial<TurnProjection>): TurnProjection {
  return {
    id: "turn-1",
    sequence: 1,
    turn_id: "turn-1",
    loop_id: "root",
    role: "assistant",
    status: "completed",
    blocks: [],
    tool_calls: [],
    ...overrides,
  }
}

function renderDeveloperTurns(turns: TurnProjection[], isViewer = false) {
  return renderToStaticMarkup(
    createElement(DeveloperMessageList, {
      sessionId: "session-1",
      turns,
      isViewer,
      isLoadingHistory: false,
      sessionStatus: "idle",
    }),
  )
}

function detailsWithSummary(html: string, summaryText: string): HTMLDetailsElement | null {
  const container = document.createElement("div")
  container.innerHTML = html
  const summary = [...container.querySelectorAll("summary")].find((node) =>
    node.textContent?.includes(summaryText),
  )
  return summary?.closest("details") ?? null
}

describe("开发者模式消息块", () => {
  it("使用投影块的真实内容，不伪造展示文本", () => {
    const payload = { source: "role", content: "实际提示词" }
    expect(formatDeveloperContent(payload)).toContain("实际提示词")
    expect(getDeveloperBlockLabel("tool_result")).toBe("工具结果")
    expect(getDeveloperBlockLabel("system_notification")).toBe("系统通知")
  })

  it("上下文投影只保留安全展示字段", () => {
    expect(contextProjectionData({
      context_kind: "agent-instructions",
      context_key: "baseline",
      context_name: "agent-instructions",
      context_order: 100,
      context_action: "published",
      context_revision: "sha256:1",
      sources: [],
    })).toMatchObject({ context_kind: "agent-instructions", sources: [] })
  })

  it("开发者模式显示原始上下文内容，不用友好摘要替代", () => {
    const rawContext = "<available_skills>\n<skill>spreadsheet</skill>\n</available_skills>"
    const html = renderDeveloperTurns([
      turn({
        id: "context-skills",
        turn_id: "context-skills",
        kind: "context",
        role: "system",
        context_kind: "skill-catalog",
        context_key: "available-skills",
        context_name: "skill-catalog",
        context_order: 200,
        context_action: "published",
        context_revision: "sha256:skills",
        display_summary: "已更新本次可用能力",
        context_content: rawContext,
      }),
    ])

    expect(html).toContain("&lt;available_skills&gt;")
    expect(html).toContain("spreadsheet")
    expect(html).not.toContain("这些能力会帮助智能体选择合适的方式完成任务。")
  })

  it("上下文注入默认折叠且可手动展开", () => {
    const rawContext = "<available_skills>spreadsheet</available_skills>"
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    act(() => {
      root.render(
        createElement(DeveloperMessageList, {
          sessionId: "session-1",
          turns: [
            turn({
              id: "context-collapsed",
              turn_id: "context-collapsed",
              kind: "context",
              role: "system",
              context_kind: "skill-catalog",
              context_key: "available-skills",
              context_name: "skill-catalog",
              context_order: 200,
              context_action: "published",
              context_revision: "sha256:skills",
              context_content: rawContext,
            }),
          ],
          isViewer: false,
          isLoadingHistory: false,
          sessionStatus: "idle",
        }),
      )
    })

    const details = container.querySelector("details")
    expect(details?.hasAttribute("open")).toBe(false)
    expect(container.textContent).toContain("spreadsheet")

    act(() => {
      container.querySelector("summary")?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    })
    expect(details?.hasAttribute("open")).toBe(true)
    act(() => root.unmount())
    container.remove()
  })

  it("只读查看者的开发者模式不显示原始上下文", () => {
    const html = renderDeveloperTurns([
      turn({
        id: "context-viewer",
        turn_id: "context-viewer",
        kind: "context",
        role: "system",
        context_kind: "skill-catalog",
        context_key: "available-skills",
        context_name: "skill-catalog",
        context_order: 200,
        context_action: "published",
        context_revision: "sha256:viewer",
        context_content: "<available_skills>private</available_skills>",
      }),
    ], true)

    expect(html).toContain("这些能力会帮助智能体选择合适的方式完成任务。")
    expect(html).not.toContain("available_skills&gt;private")
  })

  it("直接显示事件内容并隐藏内部类型标签和重复工具结果", () => {
    const html = renderDeveloperTurns([
      turn({
        id: "context-1",
        turn_id: "context-1",
        kind: "context",
        role: "system",
        context_kind: "agent-instructions",
        context_key: "baseline",
        context_name: "agent-instructions",
        context_order: 100,
        context_action: "published",
        context_revision: "sha256:1",
        display_title: "项目说明",
        blocks: [],
      }),
      turn({
        id: "assistant-1",
        turn_id: "assistant-1",
        blocks: [
          { type: "thinking", content: "先分析输入" },
          { type: "tool_use", content: {}, tool_call_id: "tool-1", tool_name: "Read" },
          { type: "tool_result", content: "正常", tool_call_id: "tool-1", tool_name: "Read" },
          { type: "tool_ui", content: "工具界面诊断" },
          { type: "tool_bridge", content: "工具桥接诊断" },
          { type: "text", content: "最终回复" },
        ],
        tool_calls: [{
          id: "tool-1",
          tool_name: "Read",
          display_name: "Read",
          arguments: JSON.stringify({ description: "检查运行状态" }),
          status: "done",
          result: "正常",
        }],
      }),
    ])

    expect(html).toContain("这些说明会帮助智能体理解当前项目和工作要求。")
    expect(html).toContain("上下文注入: agent_instructions")
    expect(html).toContain("思考")
    expect(html).toContain("读取文件")
    expect(html).toContain("检查运行状态")
    expect(html).toContain("最终回复")
    expect(html).toContain("工具界面诊断")
    expect(html).toContain("工具桥接诊断")
    expect(html.indexOf("上下文注入: agent_instructions")).toBeLessThan(html.indexOf("思考"))
    expect(html.indexOf("思考")).toBeLessThan(html.indexOf("读取文件"))
    expect(html.indexOf("读取文件")).toBeLessThan(html.indexOf("最终回复"))
    expect(html).not.toContain(">Think<")
    expect(html).not.toContain(">Read<")
    expect(html).not.toContain("工具结果")
    expect(html.match(/>结果</g)).toHaveLength(1)
    expect(html).toContain("max-w-3xl")
  })

  it("用户消息沿用右侧气泡组件", () => {
    const html = renderDeveloperTurns([
      turn({
        id: "user-1",
        turn_id: "user-1",
        role: "user",
        blocks: [{ type: "text", content: "请分析这份报告" }],
      }),
    ])

    expect(html).toContain('data-testid="user-bubble"')
    expect(html).toContain("请分析这份报告")
  })

  it("不在界面标题或常驻信息中展示投影序号", () => {
    const html = renderDeveloperTurns([
      turn({
        sequence: 180,
        blocks: [{ type: "text", content: "分析完成" }],
      }),
    ])

    expect(html).toContain("分析完成")
    expect(html).not.toContain("投影序号 180")
    expect(html).not.toContain("第 180 轮")
  })

  it("等待回答的提问默认展开，其他工具阶段仍默认折叠", () => {
    const html = renderDeveloperTurns([
      turn({
        id: "assistant-waiting",
        turn_id: "assistant-waiting",
        status: "paused",
        blocks: [
          { type: "tool_use", content: {}, tool_call_id: "ask-waiting", tool_name: "AskUserQuestion" },
          { type: "tool_use", content: {}, tool_call_id: "read-done", tool_name: "Read" },
        ],
        tool_calls: [
          {
            id: "ask-waiting",
            tool_name: "AskUserQuestion",
            display_name: "AskUserQuestion",
            arguments: JSON.stringify({
              questions: [{ question: "请选择格式", options: [{ label: "PDF" }] }],
            }),
            status: "awaiting_answer",
          },
          {
            id: "read-done",
            tool_name: "Read",
            display_name: "Read",
            arguments: JSON.stringify({ file_path: "report.md" }),
            status: "done",
            result: "报告内容",
          },
        ],
      }),
      turn({
        id: "assistant-answered",
        turn_id: "assistant-answered",
        blocks: [
          { type: "tool_use", content: {}, tool_call_id: "ask-answered", tool_name: "AskUserQuestion" },
        ],
        tool_calls: [{
          id: "ask-answered",
          tool_name: "AskUserQuestion",
          display_name: "AskUserQuestion",
          arguments: JSON.stringify({
            questions: [{ question: "请选择语言", options: [{ label: "中文" }] }],
          }),
          status: "done",
          result: JSON.stringify({
            questions: [{ question: "请选择语言", options: [{ label: "中文" }] }],
          }),
        }],
      }),
    ])

    expect(detailsWithSummary(html, "提问 · 等待回答")?.open).toBe(true)
    expect(detailsWithSummary(html, "提问 · 已完成")?.open).toBe(false)
    expect(detailsWithSummary(html, "读取文件")?.open).toBe(false)
  })

  it("暂停投影中尚未补齐工具状态的提问也默认展开", () => {
    const html = renderDeveloperTurns([
      turn({
        status: "paused",
        blocks: [{ type: "tool_use", content: {}, tool_call_id: "ask-pending", tool_name: "AskUserQuestion" }],
        tool_calls: [{
          id: "ask-pending",
          tool_name: "AskUserQuestion",
          display_name: "AskUserQuestion",
          arguments: JSON.stringify({ questions: [{ question: "请选择", options: [{ label: "确定" }] }] }),
          status: "pending",
        }],
      }),
    ])
    expect(detailsWithSummary(html, "提问 · 等待回答")?.open).toBe(true)
  })
})
