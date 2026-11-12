// @vitest-environment jsdom

import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { contextProjectionData, buildMessageContent } from "@blade-hq/agent-client/internal"
import type { TurnProjection } from "../../schemas/projection"
import { developerCitationsByTurn, DeveloperMessageList, formatDeveloperContent, getDeveloperBlockLabel } from "./DeveloperMessageList"
import { registerFakeSession } from "./test-fake-session"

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

class FakeHistoryIntersectionObserver {
  static latest: FakeHistoryIntersectionObserver | null = null
  private readonly callback: IntersectionObserverCallback

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback
    FakeHistoryIntersectionObserver.latest = this
  }

  observe() {}
  disconnect() {}

  trigger(target: Element) {
    this.callback(
      [{ target, isIntersecting: true } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    )
  }
}

describe("开发者模式消息块", () => {
  it("仅有子智能体轮次时仍可从顶部 sentinel 加载旧页", () => {
    vi.stubGlobal("IntersectionObserver", FakeHistoryIntersectionObserver)
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    const onLoadOlder = vi.fn<(beforeCommit?: () => void) => Promise<boolean>>(
      () => new Promise<boolean>(() => {}),
    )

    try {
      act(() => {
        root.render(
          createElement(DeveloperMessageList, {
            sessionId: "child-only-history",
            turns: [turn({ loop_id: "agent:child", blocks: [{ type: "text", content: "子任务" }] })],
            isViewer: false,
            isLoadingHistory: false,
            onLoadOlder,
          }),
        )
      })
      const sentinel = container.querySelector("[data-history-sentinel]")

      expect(sentinel).not.toBeNull()
      act(() => {
        FakeHistoryIntersectionObserver.latest?.trigger(sentinel as Element)
        FakeHistoryIntersectionObserver.latest?.trigger(sentinel as Element)
      })
      expect(onLoadOlder).toHaveBeenCalledTimes(1)
      expect(onLoadOlder.mock.calls[0]?.[0]).toEqual(expect.any(Function))
    } finally {
      act(() => root.unmount())
      container.remove()
      vi.unstubAllGlobals()
    }
  })

  it("按真实时序提供三泳道瀑布与四模式切换", () => {
    const html = renderDeveloperTurns([
      turn({ turn_id: "assistant-1", started_at: "2026-01-01T00:00:00.000Z", duration_ms: 1_200, first_token_ms: 200, stream_duration_ms: 1_000, first_token_delivery_ms: 18, blocks: [{ type: "text", content: "完成" }] }),
      turn({ turn_id: "assistant-2", sequence: 2, started_at: "2026-01-01T00:00:02.000Z", duration_ms: 800, first_token_ms: 100, stream_duration_ms: 200, tool_calls: [{ id: "tool-1", tool_name: "fork:Agent", display_name: "子智能体一", arguments: "{}", status: "done", duration_ms: 500, started_at: "2026-01-01T00:00:02.500Z", ran_in_parallel: true, subagent_runs: [{ run_id: "run-1", scope: "subagent", loop_id: "agent:aa", started_at: "2026-01-01T00:00:02.600Z", duration_ms: 400, status: "completed" }] }] }),
    ])
    expect(html).toContain("耗时瀑布")
    expect(html).toContain("等宽序列")
    expect(html).toContain("耗时去空档")
    expect(html).toContain("时间起点")
    expect(html).toContain("真实时间轴")
    expect(html).toContain("输入行")
    expect(html).toContain("模型行")
    expect(html).toContain("工具行")
    expect(html).toContain("data-list-record-id=\"model:request:assistant-1\"")
    expect(html).toContain("data-list-record-id=\"tool:call:assistant-2:tool-1\"")
  })

  it("未知时序时提示数量并保留等宽浏览", () => {
    const html = renderDeveloperTurns([
      turn({ turn_id: "assistant-1", duration_ms: 1_200, first_token_ms: 200, stream_duration_ms: 1_000 }),
    ])
    expect(html).toContain("耗时瀑布")
    expect(html).toContain("1 条记录缺少起点")
    expect(html).toContain("data-waterfall-record-id=")
    expect(html).not.toContain("data-record-id=")
    expect(html).toContain("data-list-record-id=\"model:request:assistant-1\"")
  })

  it("工具卡片与子智能体卡片都带复合记录锚点", () => {
    const html = renderDeveloperTurns([
      turn({
        turn_id: "assistant-1",
        tool_calls: [
          { id: "tool-1", tool_name: "bash:Bash", display_name: "执行命令", arguments: "{}", status: "done", duration_ms: 10 },
        ],
        blocks: [{ type: "text", content: "完成" }],
      }),
    ])
    expect(html).toContain("data-list-record-id=\"tool:call:assistant-1:tool-1\"")
  })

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

  it("context 只在上一轮助手回复后显示纯视觉分割线", () => {
    const html = renderDeveloperTurns([
      turn({ turn_id: "assistant-previous", blocks: [{ type: "text", content: "上一轮最终回复" }] }),
      turn({
        turn_id: "context-next",
        kind: "context",
        role: "system",
        context_kind: "runtime-context",
        context_key: "runtime",
        context_name: "runtime-context",
        context_order: 300,
        context_action: "published",
        context_revision: "sha256:runtime",
        context_content: "内部上下文",
      }),
      turn({ turn_id: "user-next", role: "user", blocks: [{ type: "text", content: "下一条消息" }] }),
    ])
    expect(html).not.toContain("下一轮上下文")
    const divider = 'aria-hidden="true" class="my-2 h-px w-full'
    const dividerIndex = html.indexOf(divider)
    expect(dividerIndex).toBeGreaterThan(-1)
    expect(html.indexOf("上一轮最终回复")).toBeLessThan(dividerIndex)
    expect(dividerIndex).toBeLessThan(html.indexOf("runtime_context"))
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
    expect(html).toContain("agent_instructions")
    expect(html).toContain("思考")
    expect(html).toContain("读取文件")
    expect(html).toContain("检查运行状态")
    expect(html).toContain("最终回复")
    expect(html).toContain("工具界面诊断")
    expect(html).toContain("工具桥接诊断")
    expect(html.indexOf("agent_instructions")).toBeLessThan(html.indexOf("思考"))
    expect(html.indexOf("思考")).toBeLessThan(html.indexOf("读取文件"))
    expect(html.indexOf("读取文件")).toBeLessThan(html.indexOf("最终回复"))
    expect(html).not.toContain(">Think<")
    expect(html).not.toContain(">Read<")
    expect(html).not.toContain("工具结果")
    expect(html.match(/>结果</g)).toHaveLength(1)
    expect(html).toContain("max-w-5xl")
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

    expect(html).toContain('part="user-bubble"')
    expect(html).toContain("请分析这份报告")
  })

  it("文件类工具标题显示绝对路径", () => {
    const html = renderDeveloperTurns([
      turn({
        turn_id: "file-tool",
        tool_calls: [{
          id: "file-tool-call",
          tool_name: "Edit",
          display_name: "Edit",
          arguments: JSON.stringify({ file_path: "/workspace/reports/季度报告.md" }),
          status: "done",
          result: null,
        }],
      }),
    ])

    expect(html).toContain("编辑文件")
    expect(html).toContain("· /workspace/reports/季度报告.md")
  })

  it("MultiEdit 标题区分多个文件路径", () => {
    const html = renderDeveloperTurns([
      turn({
        turn_id: "multi-file-tool",
        tool_calls: [{
          id: "multi-file-tool-call",
          tool_name: "MultiEdit",
          display_name: "MultiEdit",
          arguments: JSON.stringify({ files: [
            { file_path: "/workspace/a.md" },
            { file_path: "/workspace/b.md" },
          ] }),
          status: "done",
          result: null,
        }],
      }),
    ])

    expect(html).toContain("编辑文件")
    expect(html).toContain("· /workspace/a.md、/workspace/b.md")
  })

  it("不为历史系统提醒创建空用户气泡", () => {
    const html = renderDeveloperTurns([
      turn({
        id: "legacy-system-reminder",
        turn_id: "legacy-system-reminder",
        role: "user",
        blocks: [{
          type: "text",
          content: "<system-reminder>后台任务已完成</system-reminder>",
        }],
      }),
    ])

    expect(html).not.toContain('part="user-bubble"')
    expect(html).not.toContain("后台任务已完成")
  })

  it("保留开发者模式中的旧版子智能体上下文", () => {
    const legacyForkContext = [
      "父智能体在派生你之前已经完成了一些操作。",
      "可通过 `read_file` 读取。",
      "# 你的任务",
      "检查报告中的异常数据",
    ].join("\n")
    const html = renderDeveloperTurns([
      turn({
        id: "legacy-fork-parent",
        turn_id: "legacy-fork-parent",
        blocks: [{ type: "tool_use", content: {}, tool_call_id: "legacy-agent", tool_name: "Agent" }],
        tool_calls: [{
          id: "legacy-agent",
          tool_name: "Agent",
          display_name: "Agent",
          arguments: JSON.stringify({ description: "检查报告" }),
          status: "done",
        }],
      }),
      turn({
        id: "legacy-fork-context",
        turn_id: "legacy-fork-context",
        loop_id: "agent:legacy",
        parent_fork_tool_call_id: "legacy-agent",
        role: "user",
        blocks: [{ type: "text", content: legacyForkContext }],
      }),
    ])

    expect(html).toContain("检查报告中的异常数据")
  })

  it("开发者模式只显示 root 顶层，并将子智能体 turn 收入默认折叠卡片", () => {
    const html = renderDeveloperTurns([
      turn({
        id: "root-agent",
        turn_id: "root-agent",
        blocks: [
          { type: "tool_use", content: {}, tool_call_id: "agent-call", tool_name: "Agent" },
          { type: "text", content: "父智能体最终回复" },
        ],
        tool_calls: [{
          id: "agent-call",
          tool_name: "Agent",
          display_name: "Agent",
          arguments: JSON.stringify({ description: "检查报告" }),
          status: "done",
        }],
      }),
      turn({
        id: "child-turn",
        turn_id: "child-turn",
        loop_id: "agent:child",
        parent_fork_tool_call_id: "agent-call",
        blocks: [{ type: "text", content: "子智能体内部回复" }],
      }),
    ])

    const container = document.createElement("div")
    container.innerHTML = html
    const agentCard = detailsWithSummary(html, "子智能体")
    expect(agentCard?.open).toBe(false)
    expect(container.textContent).toContain("父智能体最终回复")
    expect(container.textContent).toContain("子智能体内部回复")
    expect(container.querySelectorAll("summary")).toHaveLength(1)
  })

  it("流式子 turn 缺少顶层父 ID 时沿用 child loop 的归属", () => {
    const fake = registerFakeSession("session-1", {
      agentLoops: {
        "agent:child": {
          toolCallId: "agent-call",
          description: "检查报告",
          status: "running",
        },
      },
    })
    const html = renderDeveloperTurns([
      turn({
        turn_id: "root-agent-streaming",
        blocks: [{ type: "tool_use", content: {}, tool_call_id: "agent-call", tool_name: "Agent" }],
        tool_calls: [{
          id: "agent-call",
          tool_name: "Agent",
          display_name: "Agent",
          arguments: JSON.stringify({ description: "检查报告" }),
          status: "pending",
        }],
      }),
      turn({
        turn_id: "child-streaming",
        loop_id: "agent:child",
        status: "streaming",
        blocks: [{ type: "text", content: "实时子智能体回复" }],
      }),
    ])
    expect(html).toContain("实时子智能体回复")
    expect(detailsWithSummary(html, "子智能体")?.open).toBe(false)
    fake.dispose()
  })

  it("子智能体等待回答时自动展开并提示状态", () => {
    const html = renderDeveloperTurns([
      turn({
        turn_id: "root-question-agent",
        blocks: [{ type: "tool_use", content: {}, tool_call_id: "agent-question", tool_name: "Agent" }],
        tool_calls: [{
          id: "agent-question",
          tool_name: "Agent",
          display_name: "Agent",
          arguments: JSON.stringify({ description: "需要确认" }),
          status: "awaiting_answer",
        }],
      }),
      turn({
        turn_id: "child-question",
        loop_id: "agent:question",
        status: "paused",
        parent_fork_tool_call_id: "agent-question",
        blocks: [{ type: "tool_use", content: {}, tool_call_id: "question", tool_name: "AskUserQuestion" }],
        tool_calls: [{
          id: "question",
          tool_name: "AskUserQuestion",
          display_name: "AskUserQuestion",
          arguments: JSON.stringify({ questions: [{ question: "请选择", options: [{ label: "继续" }] }] }),
          status: "awaiting_answer",
        }],
      }),
    ])
    const card = detailsWithSummary(html, "子智能体")
    expect(card?.open).toBe(true)
    expect(html).toContain("等待回答")
  })

  it("流式 nested child loop 沿用已归属父 loop 的 Agent 调用", () => {
    const html = renderDeveloperTurns([
      turn({
        turn_id: "root-outer-agent",
        blocks: [{ type: "tool_use", content: {}, tool_call_id: "outer-agent", tool_name: "Agent" }],
        tool_calls: [{
          id: "outer-agent",
          tool_name: "Agent",
          display_name: "Agent",
          arguments: JSON.stringify({ description: "外层任务" }),
          status: "pending",
        }],
      }),
      turn({
        turn_id: "outer-streaming",
        loop_id: "agent:outer",
        status: "streaming",
        blocks: [
          { type: "tool_use", content: {}, tool_call_id: "nested-agent", tool_name: "Agent" },
          { type: "text", content: "外层实时回复" },
        ],
        tool_calls: [{
          id: "nested-agent",
          tool_name: "Agent",
          display_name: "Agent",
          arguments: JSON.stringify({ description: "内层任务" }),
          status: "pending",
        }],
      }),
      turn({
        turn_id: "nested-streaming",
        loop_id: "agent:nested",
        status: "streaming",
        blocks: [{ type: "text", content: "内层实时回复" }],
      }),
    ])
    expect(html).toContain("外层实时回复")
    expect(html).toContain("内层实时回复")
  })

  it("仅有 tool_use block 的暂停提问也会展开子智能体卡片", () => {
    const html = renderDeveloperTurns([
      turn({
        turn_id: "root-block-question-agent",
        blocks: [{ type: "tool_use", content: {}, tool_call_id: "block-agent", tool_name: "Agent" }],
        tool_calls: [{
          id: "block-agent",
          tool_name: "Agent",
          display_name: "Agent",
          arguments: JSON.stringify({ description: "检查提问" }),
          status: "pending",
        }],
      }),
      turn({
        turn_id: "child-block-question",
        loop_id: "agent:block-question",
        status: "paused",
        parent_fork_tool_call_id: "block-agent",
        blocks: [{ type: "tool_use", content: {}, tool_call_id: "block-question", tool_name: "AskUserQuestion" }],
        tool_calls: [],
      }),
    ])
    const card = detailsWithSummary(html, "子智能体")
    expect(card?.open).toBe(true)
    expect(html).toContain("等待回答")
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

  it("失败的提问在开发者视角保留工具错误结果", () => {
    const html = renderDeveloperTurns([
      turn({
        blocks: [{ type: "tool_use", content: {}, tool_call_id: "ask-failed", tool_name: "AskUserQuestion" }],
        tool_calls: [{
          id: "ask-failed",
          tool_name: "AskUserQuestion",
          display_name: "AskUserQuestion",
          arguments: JSON.stringify({ questions: [{ question: "要上线吗？", options: [{ label: "继续" }] }] }),
          status: "error",
          result: JSON.stringify({ error: "提问工具执行失败" }),
        }],
      }),
    ])

    expect(html).toContain("提问工具执行失败")
    expect(html).toContain("结果")
    expect(html).not.toContain("blade-chat-ask-card")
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

describe("开发者模式新发言顶置", () => {
  function defineScrollGeometry(
    element: HTMLElement,
    initial: { scrollTop: number; scrollHeight: number; clientHeight: number },
  ) {
    let scrollTop = initial.scrollTop
    let scrollHeight = initial.scrollHeight
    Object.defineProperty(element, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value
      },
    })
    Object.defineProperty(element, "scrollHeight", {
      configurable: true,
      get: () => scrollHeight,
    })
    Object.defineProperty(element, "clientHeight", {
      configurable: true,
      value: initial.clientHeight,
    })
    return { setScrollHeight: (value: number) => { scrollHeight = value } }
  }

  it("顶置期间 onScroll 的几何判定不会把 followBottom 悄悄改回 true", () => {
    const scrollIntoViewSpy = vi.fn()
    const originalScrollIntoView = window.HTMLElement.prototype.scrollIntoView
    window.HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy

    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)

    try {
      const optimisticUserTurn = turn({
        turn_id: "local-user-1",
        role: "user",
        status: "streaming",
        blocks: [{ type: "text", content: "解释一下 electron 怎么和后端通信的" }],
      })

      act(() => {
        root.render(
          createElement(DeveloperMessageList, {
            sessionId: "session-pin",
            turns: [optimisticUserTurn],
            isViewer: false,
            isLoadingHistory: false,
            sessionStatus: "running",
            isStreaming: true,
          }),
        )
      })

      const scrollElement = container.querySelector(".overflow-y-auto") as HTMLDivElement | null
      expect(scrollElement).not.toBeNull()
      if (!scrollElement) return

      const geometry = defineScrollGeometry(scrollElement, {
        scrollTop: 0,
        scrollHeight: 200,
        clientHeight: 600,
      })

      act(() => {
        scrollElement.dispatchEvent(new Event("scroll"))
      })

      const confirmedUserTurn = turn({
        ...optimisticUserTurn,
        turn_id: "turn-42",
        id: "turn-42",
        status: "completed",
      })
      const assistantTurn = turn({
        turn_id: "assistant-42",
        id: "assistant-42",
        sequence: 2,
        role: "assistant",
        status: "streaming",
        blocks: [{ type: "text", content: "Electron 用 Node.js + Chromium……" }],
      })
      geometry.setScrollHeight(400)

      act(() => {
        root.render(
          createElement(DeveloperMessageList, {
            sessionId: "session-pin",
            turns: [confirmedUserTurn, assistantTurn],
            isViewer: false,
            isLoadingHistory: false,
            sessionStatus: "running",
            isStreaming: true,
          }),
        )
      })

      expect(scrollElement.scrollTop).toBe(0)
    } finally {
      act(() => root.unmount())
      container.remove()
      window.HTMLElement.prototype.scrollIntoView = originalScrollIntoView
    }
  })

  it("上面已经有大量历史时，顶置期间同样不会被拉回去（这个组件没有虚拟列表，历史长度不影响这条防护）", () => {
    const scrollIntoViewSpy = vi.fn()
    const originalScrollIntoView = window.HTMLElement.prototype.scrollIntoView
    window.HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy

    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)

    try {
      const historyTurns: TurnProjection[] = []
      for (let i = 0; i < 30; i += 1) {
        historyTurns.push(
          turn({
            turn_id: `history-user-${i}`,
            id: `history-user-${i}`,
            sequence: i * 2 + 1,
            role: "user",
            blocks: [{ type: "text", content: `历史问题 ${i}` }],
          }),
        )
        historyTurns.push(
          turn({
            turn_id: `history-assistant-${i}`,
            id: `history-assistant-${i}`,
            sequence: i * 2 + 2,
            role: "assistant",
            blocks: [{ type: "text", content: `历史回复 ${i}`.repeat(20) }],
          }),
        )
      }

      const optimisticUserTurn = turn({
        turn_id: "local-user-1",
        role: "user",
        status: "streaming",
        sequence: 1000,
        blocks: [{ type: "text", content: "解释一下 electron 怎么和后端通信的" }],
      })

      act(() => {
        root.render(
          createElement(DeveloperMessageList, {
            sessionId: "session-pin-long-history",
            turns: [...historyTurns, optimisticUserTurn],
            isViewer: false,
            isLoadingHistory: false,
            sessionStatus: "running",
            isStreaming: true,
          }),
        )
      })

      const scrollElement = container.querySelector(".overflow-y-auto") as HTMLDivElement | null
      expect(scrollElement).not.toBeNull()
      if (!scrollElement) return

      const geometry = defineScrollGeometry(scrollElement, {
        scrollTop: 0,
        scrollHeight: 8000,
        clientHeight: 600,
      })

      act(() => {
        scrollElement.dispatchEvent(new Event("scroll"))
      })

      const confirmedUserTurn = turn({
        ...optimisticUserTurn,
        turn_id: "turn-1000",
        id: "turn-1000",
        status: "completed",
      })
      const assistantTurn = turn({
        turn_id: "assistant-1000",
        id: "assistant-1000",
        sequence: 1001,
        role: "assistant",
        status: "streaming",
        blocks: [{ type: "text", content: "Electron 用 Node.js + Chromium……" }],
      })
      geometry.setScrollHeight(8200)

      act(() => {
        root.render(
          createElement(DeveloperMessageList, {
            sessionId: "session-pin-long-history",
            turns: [...historyTurns, confirmedUserTurn, assistantTurn],
            isViewer: false,
            isLoadingHistory: false,
            sessionStatus: "running",
            isStreaming: true,
          }),
        )
      })

      expect(scrollElement.scrollTop).toBe(0)
    } finally {
      act(() => root.unmount())
      container.remove()
      window.HTMLElement.prototype.scrollIntoView = originalScrollIntoView
    }
  })

  it("回复长到超出一屏后顶置真正释放——不再没完没了地把手动滚动纠正回去", () => {
    const scrollIntoViewSpy = vi.fn()
    const originalScrollIntoView = window.HTMLElement.prototype.scrollIntoView
    window.HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy
    const originalGetBoundingClientRect = window.HTMLElement.prototype.getBoundingClientRect

    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)

    try {
      const userTurn = turn({
        turn_id: "turn-user-1",
        role: "user",
        status: "completed",
        blocks: [{ type: "text", content: "给我一张很长的表格" }],
      })

      act(() => {
        root.render(
          createElement(DeveloperMessageList, {
            sessionId: "session-overflow",
            turns: [userTurn],
            isViewer: false,
            isLoadingHistory: false,
            sessionStatus: "running",
            isStreaming: true,
          }),
        )
      })

      const scrollElement = container.querySelector(".overflow-y-auto") as HTMLDivElement | null
      expect(scrollElement).not.toBeNull()
      if (!scrollElement) return

      const ANCHOR_ABS_TOP = 100
      window.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
        if (this === scrollElement) {
          return { top: 0, bottom: 600, left: 0, right: 0, width: 0, height: 600, x: 0, y: 0, toJSON() {} }
        }
        if (this.id === "developer-entry-turn-user-1") {
          const top = ANCHOR_ABS_TOP - scrollElement.scrollTop
          return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON() {} }
        }
        return originalGetBoundingClientRect.call(this)
      }

      const geometry = defineScrollGeometry(scrollElement, {
        scrollTop: 0,
        scrollHeight: 300,
        clientHeight: 600,
      })

      act(() => {
        root.render(
          createElement(DeveloperMessageList, {
            sessionId: "session-overflow",
            turns: [
              userTurn,
              turn({
                turn_id: "assistant-1",
                id: "assistant-1",
                sequence: 2,
                role: "assistant",
                status: "streaming",
                blocks: [{ type: "text", content: "第一行" }],
              }),
            ],
            isViewer: false,
            isLoadingHistory: false,
            sessionStatus: "running",
            isStreaming: true,
          }),
        )
      })
      expect(scrollElement.scrollTop).toBe(100)

      geometry.setScrollHeight(1400)
      act(() => {
        root.render(
          createElement(DeveloperMessageList, {
            sessionId: "session-overflow",
            turns: [
              userTurn,
              turn({
                turn_id: "assistant-1",
                id: "assistant-1",
                sequence: 2,
                role: "assistant",
                status: "streaming",
                blocks: [{ type: "text", content: "第一行\n第二行\n第三行……很长很长的表格" }],
              }),
            ],
            isViewer: false,
            isLoadingHistory: false,
            sessionStatus: "running",
            isStreaming: true,
          }),
        )
      })

      scrollElement.scrollTop = 500

      geometry.setScrollHeight(2000)
      act(() => {
        root.render(
          createElement(DeveloperMessageList, {
            sessionId: "session-overflow",
            turns: [
              userTurn,
              turn({
                turn_id: "assistant-1",
                id: "assistant-1",
                sequence: 2,
                role: "assistant",
                status: "streaming",
                blocks: [{ type: "text", content: "第一行\n第二行\n第三行\n第四行……表格继续长" }],
              }),
            ],
            isViewer: false,
            isLoadingHistory: false,
            sessionStatus: "running",
            isStreaming: true,
          }),
        )
      })

      expect(scrollElement.scrollTop).toBe(500)
    } finally {
      act(() => root.unmount())
      container.remove()
      window.HTMLElement.prototype.scrollIntoView = originalScrollIntoView
      window.HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect
    }
  })

  it("空白还没收完（仍在撑住）期间，拖动滚动条也要立刻让位，不用等回复填满一屏", () => {
    // 回归用例：上一个用例覆盖的是"回复已经超出一屏、顶置转折点释放"这条
    // 路径；这里专门覆盖更早的窗口——锚点下方内容还远没有填满一屏（一直
    // 处于"需要纠正 effect 撑住"的状态），用户这时候拖滚动条，旧实现完全
    // 没有退出通道：纠正 effect 只在内容变化（ResizeObserver/turns 变化）
    // 时才会重新跑一次去发现"漂移变了"，拖滚动条这种不改变内容、只改变
    // scrollTop 的操作，纠正 effect 根本不知道发生过，下一次内容变化触发
    // 纠正时就会把用户刚拖到的位置直接拽回锚点——观感就是"生成到一定
    // 程度之前拖不动滚动条"。这里把 scrollHeight 钉死在一个远小于一屏的
    // 常量，确保空白全程不会自然收完，专门验证 onScroll 里新增的这条
    // "手动滚动随时能让位"防护。
    const scrollIntoViewSpy = vi.fn()
    const originalScrollIntoView = window.HTMLElement.prototype.scrollIntoView
    window.HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy
    const originalGetBoundingClientRect = window.HTMLElement.prototype.getBoundingClientRect

    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)

    try {
      const userTurn = turn({
        turn_id: "turn-user-1",
        role: "user",
        status: "completed",
        blocks: [{ type: "text", content: "给我一张很长的表格" }],
      })

      act(() => {
        root.render(
          createElement(DeveloperMessageList, {
            sessionId: "session-drag-mid-hold",
            turns: [userTurn],
            isViewer: false,
            isLoadingHistory: false,
            sessionStatus: "running",
            isStreaming: true,
          }),
        )
      })

      const scrollElement = container.querySelector(".overflow-y-auto") as HTMLDivElement | null
      expect(scrollElement).not.toBeNull()
      if (!scrollElement) return

      const ANCHOR_ABS_TOP = 100
      window.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
        if (this === scrollElement) {
          return { top: 0, bottom: 600, left: 0, right: 0, width: 0, height: 600, x: 0, y: 0, toJSON() {} }
        }
        if (this.id === "developer-entry-turn-user-1") {
          const top = ANCHOR_ABS_TOP - scrollElement.scrollTop
          return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON() {} }
        }
        return originalGetBoundingClientRect.call(this)
      }

      defineScrollGeometry(scrollElement, { scrollTop: 0, scrollHeight: 300, clientHeight: 600 })

      act(() => {
        root.render(
          createElement(DeveloperMessageList, {
            sessionId: "session-drag-mid-hold",
            turns: [
              userTurn,
              turn({
                turn_id: "assistant-1",
                id: "assistant-1",
                sequence: 2,
                role: "assistant",
                status: "streaming",
                blocks: [{ type: "text", content: "第一行" }],
              }),
            ],
            isViewer: false,
            isLoadingHistory: false,
            sessionStatus: "running",
            isStreaming: true,
          }),
        )
      })
      expect(scrollElement.scrollTop).toBe(100)

      act(() => {
        scrollElement.scrollTop = 40
        scrollElement.dispatchEvent(new Event("scroll", { bubbles: true }))
      })

      act(() => {
        root.render(
          createElement(DeveloperMessageList, {
            sessionId: "session-drag-mid-hold",
            turns: [
              userTurn,
              turn({
                turn_id: "assistant-1",
                id: "assistant-1",
                sequence: 2,
                role: "assistant",
                status: "streaming",
                blocks: [{ type: "text", content: "第一行\n第二行" }],
              }),
            ],
            isViewer: false,
            isLoadingHistory: false,
            sessionStatus: "running",
            isStreaming: true,
          }),
        )
      })

      expect(scrollElement.scrollTop).toBe(40)
    } finally {
      act(() => root.unmount())
      container.remove()
      window.HTMLElement.prototype.scrollIntoView = originalScrollIntoView
      window.HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect
    }
  })

  it("在流式回复中途切入轨迹视图并上滚查看历史时，后续流式增量不拽回底部且展示回到底部按钮", () => {
    const container = document.createElement("div")
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      const userTurn = turn({
        turn_id: "turn-u1",
        role: "user",
        status: "completed",
        blocks: [{ type: "text", content: "检查流水日志" }],
      })

      act(() => {
        root.render(
          createElement(DeveloperMessageList, {
            sessionId: "session-midstream-scroll",
            turns: [
              userTurn,
              turn({
                turn_id: "turn-a1",
                id: "turn-a1",
                sequence: 2,
                role: "assistant",
                status: "streaming",
                blocks: [{ type: "text", content: "第一批长输出" }],
              }),
            ],
            isViewer: false,
            isLoadingHistory: false,
            sessionStatus: "running",
            isStreaming: true,
          }),
        )
      })

      const scrollElement = container.querySelector(".overflow-y-auto") as HTMLDivElement | null
      expect(scrollElement).not.toBeNull()
      if (!scrollElement) return

      const geometry = defineScrollGeometry(scrollElement, {
        scrollTop: 1400,
        scrollHeight: 2000,
        clientHeight: 600,
      })

      // 用户向上滚回 300px 查看历史记录
      act(() => {
        scrollElement.scrollTop = 300
        scrollElement.dispatchEvent(new Event("scroll", { bubbles: true }))
      })
      expect(container.querySelector('[aria-label="回到底部"]')).not.toBeNull()

      // 流式继续增长，不应强行把 scrollTop 拽回 2400
      geometry.setScrollHeight(2400)
      act(() => {
        root.render(
          createElement(DeveloperMessageList, {
            sessionId: "session-midstream-scroll",
            turns: [
              userTurn,
              turn({
                turn_id: "turn-a1",
                id: "turn-a1",
                sequence: 2,
                role: "assistant",
                status: "streaming",
                blocks: [{ type: "text", content: "第一批长输出\n第二批新增流式输出" }],
              }),
            ],
            isViewer: false,
            isLoadingHistory: false,
            sessionStatus: "running",
            isStreaming: true,
          }),
        )
      })
      expect(scrollElement.scrollTop).toBe(300)

      // 点击「回到底部」恢复跟随底部并收起浮钮
      const backBtn = container.querySelector<HTMLButtonElement>('[aria-label="回到底部"]')
      expect(backBtn).not.toBeNull()
      act(() => {
        backBtn?.click()
      })
      expect(scrollElement.scrollTop).toBe(2400)
      expect(container.querySelector('[aria-label="回到底部"]')).toBeNull()
    } finally {
      act(() => root.unmount())
      container.remove()
    }
  })
})


describe("子智能体卡片状态", () => {
  function taskTurns(status: "pending" | "awaiting_answer" = "pending"): TurnProjection[] {
    return [turn({
      turn_id: "card-parent",
      blocks: [{ type: "tool_use", tool_call_id: "card-agent", tool_name: "Agent", content: {} }],
      tool_calls: [{ id: "card-agent", tool_name: "Agent", display_name: "Agent", arguments: '{"description":"核验数据"}', status }],
    })]
  }
  it("尚未收到子轮次时就显示独立卡片", () => {
    const html = renderDeveloperTurns(taskTurns())
    expect(html).toContain('data-agent-card="running"')
    expect(detailsWithSummary(html, "子智能体")?.open).toBe(false)
    expect(detailsWithSummary(html, "子智能体")?.textContent).toContain("核验数据")
  })
  it("折叠标题持续显示最新动作", () => {
    const turns = [...taskTurns(), turn({
      turn_id: "card-child", loop_id: "card-child", parent_fork_tool_call_id: "card-agent", status: "streaming",
      blocks: [{ type: "text", content: "正在核对最新一批数据" }],
    })]
    const card = detailsWithSummary(renderDeveloperTurns(turns), "子智能体")
    expect(card?.open).toBe(false)
    expect(card?.querySelector("summary")?.textContent).toContain("正在核对最新一批数据")
  })
  it("已提交答案的旧问题不再触发提问状态", () => {
    const fake = registerFakeSession("session-1", {
      askAnswers: { "card-question": { selections: { 0: [0] }, custom: {} } },
    })
    const container = document.createElement("div")
    const root = createRoot(container)
    try {
      const turns = [...taskTurns("awaiting_answer"), turn({
        turn_id: "card-question-turn", loop_id: "card-child", parent_fork_tool_call_id: "card-agent", status: "paused",
        blocks: [{ type: "tool_use", tool_call_id: "card-question", tool_name: "AskUserQuestion", content: { questions: [{ question: "选择范围", options: [{ label: "全部" }] }] } }],
      })]
      act(() => root.render(createElement(DeveloperMessageList, { sessionId: "session-1", turns, isViewer: false, isLoadingHistory: false, sessionStatus: "idle" })))
      expect(container.querySelector('[data-agent-card="waiting_input"]')).toBeNull()
      expect(container.querySelector<HTMLDetailsElement>("[data-agent-card]")?.open).toBe(false)
    } finally {
      act(() => root.unmount())
      fake.dispose()
    }
  })
})


describe("开发者视图插件引用", () => {
  function evidenceTurn(id: string, n = 1): TurnProjection {
    return turn({ turn_id: id, tool_calls: [{
      id, tool_name: "plugin_run", display_name: "检索资料", arguments: "{}", result: "ok", status: "done",
      evidence: [{ n, tool_call_id: id, id: "policy", title: "差旅制度", text: "每晚600元", plugin: "knowledge-library", server: "library", source: "plugin:knowledge-library/library", digest: "digest", loop: "root", branch: "main" }],
    }] })
  }

  it("跨模型请求保留证据，Context 不清除，下一用户回合不沿用", () => {
    const turns = [
      turn({ turn_id: "user-1", role: "user", blocks: [{ type: "text", content: "问题一" }] }), evidenceTurn("search"),
      turn({ turn_id: "context", kind: "context", role: "user" }),
      turn({ turn_id: "reminder", role: "user", blocks: [{ type: "text", content: "<system-reminder>后台任务完成</system-reminder>" }] }),
      turn({ turn_id: "notification", role: "user", blocks: [{ type: "text", content: "<system-notification>已完成</system-notification>" }] }),
      turn({ turn_id: "parts-reminder", role: "user", blocks: [{ type: "text", content: [{ type: "text", text: "<system-reminder>数组后台提示</system-reminder>" }] }] }),
      turn({ turn_id: "parts-notification", role: "user", blocks: [{ type: "text", content: [{ type: "text", text: "<system-notification>数组后台提示</system-notification>" }] }] }),
      turn({ turn_id: "answer", blocks: [{ type: "text", content: "上限600元[1]" }] }),
      turn({ turn_id: "user-2", role: "user", blocks: [{ type: "text", content: "问题二" }] }), turn({ turn_id: "next-answer" }),
    ]
    const sources = developerCitationsByTurn(turns, new Map())
    expect(sources.get("answer")?.[1]).toMatchObject({ text: "每晚600元", snapshot: true })
    expect(sources.get("next-answer")).toEqual({})
    expect(renderDeveloperTurns(turns)).toContain("引用来源：差旅制度")
    expect(renderDeveloperTurns(turns)).not.toContain("数组后台提示")
  })

  it.each(["stream", "history"])("%s 纯图片用户消息可见并开启新的引用回合", async (channel) => {
    const { ClientProjectionBuilder } = await import("@blade-hq/agent-client/internal")
    const image = { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }
    let imageTurn: TurnProjection
    if (channel === "stream") {
      const update = new ClientProjectionBuilder().processEvent({ type: "user:message", payload: { entry_id: "image-user", content: [image] } })!.find(item => item.kind === "upsert")!
      if (update.kind !== "upsert") throw new Error("missing user turn")
      imageTurn = update.turn
    } else {
      imageTurn = turn({ role: "user", turn_id: "image-user", blocks: [{ type: "text", content: [image] }] })
    }
    const turns = [turn({ role: "user", turn_id: "first", blocks: [{ type: "text", content: "问题一" }] }), evidenceTurn("search"), imageTurn, turn({ turn_id: "after-image" })]
    const sources = developerCitationsByTurn(turns, new Map())
    expect(sources.get("search")?.[1]).toMatchObject({ text: "每晚600元" })
    expect(sources.get("after-image")).toEqual({})
    const html = renderDeveloperTurns(turns)
    expect(html).toContain('src="data:image/png;base64,AA=="')
    expect(html).not.toContain('&quot;image_url&quot;')
  })

  it("Web 上传文件的输入构造仍显示附件，不丢失用户回合", () => {
    const content = buildMessageContent("", [{ kind: "file", name: "report.txt", uploadedPath: "/workspace/report.txt" }])
    const turns = [evidenceTurn("search"), turn({ role: "user", turn_id: "file-user", blocks: [{ type: "text", content }] }), turn({ turn_id: "after-file" })]
    expect(renderDeveloperTurns(turns)).toContain("report.txt")
    expect(developerCitationsByTurn(turns, new Map()).get("after-file")).toEqual({})
  })

  it("子智能体证据能用于根回答，保持 SDK 的冲突编号判定", () => {
    const agent = turn({ turn_id: "agent", tool_calls: [{ id: "agent-call", tool_name: "Agent", display_name: "子任务", arguments: "{}", result: "ok", status: "done" }] })
    const child = evidenceTurn("child-search")
    const answer = turn({ turn_id: "answer" })
    const children = new Map([["agent-call", [child]]])
    expect(developerCitationsByTurn([agent, answer], children).get("answer")?.[1]?.toolCallId).toBe("child-search")
    expect(developerCitationsByTurn([agent, evidenceTurn("other-search"), answer], children).get("answer")).toEqual({})
  })
})
