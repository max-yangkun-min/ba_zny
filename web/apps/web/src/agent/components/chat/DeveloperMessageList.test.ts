// @vitest-environment jsdom

import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { contextProjectionData } from "@blade-hq/agent-client"
import type { TurnProjection } from "../../schemas/projection"
import { useChatStore } from "../../stores/chat-store"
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
    // 默认等宽序列：与时间无关，仍能看到全部记录。
    expect(html).toContain("耗时瀑布")
    expect(html).toContain("等宽序列")
    expect(html).toContain("耗时去空档")
    expect(html).toContain("时间起点")
    expect(html).toContain("真实时间轴")
    expect(html).toContain("输入行")
    expect(html).toContain("模型行")
    expect(html).toContain("工具行")
    // 稳定复合锚点，供深层定位使用；必须是 list 侧属性，不能和瀑布自己的条
    // 共用（两者在同一个滚动容器里，共用会导致定位到自己）。
    expect(html).toContain("data-list-record-id=\"model:request:assistant-1\"")
    expect(html).toContain("data-list-record-id=\"tool:call:assistant-2:tool-1\"")
  })

  it("未知时序时提示数量并保留等宽浏览", () => {
    const html = renderDeveloperTurns([
      turn({ turn_id: "assistant-1", duration_ms: 1_200, first_token_ms: 200, stream_duration_ms: 1_000 }),
    ])
    expect(html).toContain("耗时瀑布")
    expect(html).toContain("1 条记录缺少起点")
    // 瀑布条用独立属性，避免定位时误命中自己。
    expect(html).toContain("data-waterfall-record-id=")
    expect(html).not.toContain("data-record-id=")
    // 时间模式被排除，但记录仍在等宽模式下可见。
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
    // 分割线是纯视觉 hairline，位于上一轮回复之后、context 行之前。
    // 页面上还有瀑布图图例等其他 aria-hidden 元素，因此断言要定位到 hairline 本身。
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

    expect(html).not.toContain('data-testid="user-bubble"')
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
    const agentCard = detailsWithSummary(html, "派生子智能体")
    expect(agentCard?.open).toBe(false)
    expect(container.textContent).toContain("父智能体最终回复")
    expect(container.textContent).toContain("子智能体内部回复")
    expect(container.querySelectorAll("summary")).toHaveLength(1)
  })

  it("流式子 turn 缺少顶层父 ID 时沿用 child loop 的归属", () => {
    useChatStore.setState({
      agentLoops: {
        "session-1": {
          "agent:child": {
            toolCallId: "agent-call",
            description: "检查报告",
            status: "running",
          },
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
    expect(detailsWithSummary(html, "派生子智能体")?.open).toBe(false)
    useChatStore.setState({ agentLoops: {} })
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
    const card = detailsWithSummary(html, "派生子智能体")
    expect(card?.open).toBe(true)
    expect(html).toContain("派生子智能体 — 等待回答")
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
    const card = detailsWithSummary(html, "派生子智能体")
    expect(card?.open).toBe(true)
    expect(html).toContain("派生子智能体 — 等待回答")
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
