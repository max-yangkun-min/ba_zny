/**
 * Mock event sequences for Chat UI development.
 *
 * Each scenario is an array of MockEvent objects that simulate
 * the Socket.IO event stream by directly calling Zustand store methods.
 *
 * Access the dev page at /chat-dev
 */

export const MOCK_SESSION_ID = "chat-dev-mock"

/**
 * A single mock event that maps to a store method call.
 * `delay` is milliseconds to wait before executing this event.
 */
export type MockEvent =
  | { delay: number; type: "streaming:start" }
  | { delay: number; type: "streaming:stop" }
  | { delay: number; type: "user_message"; content: string }
  | { delay: number; type: "delta"; content: string; loopName?: string }
  | { delay: number; type: "reasoning_delta"; content: string; loopName?: string }
  | {
      delay: number
      type: "tool_call_created"
      id: string
      index: number
      name: string
      arguments: string
      loopName?: string
    }
  | {
      delay: number
      type: "tool_result"
      toolCallId: string
      name: string
      content: string
      loopName?: string
    }
  | {
      delay: number
      type: "response_done"
      content?: string
      reasoning?: string
      loopName?: string
      toolCalls?: { id: string; function: { name: string; arguments: string } }[]
    }
  | {
      delay: number
      type: "agent_start"
      loopName: string
      toolCallId: string
      description: string
    }
  | {
      delay: number
      type: "agent_end"
      loopName: string
      ok: boolean
      error?: string
    }
  | { delay: number; type: "error"; message: string }
  | { delay: number; type: "mark_interrupted" }

// ---------------------------------------------------------------------------
// Scenario 1: Simple text response
// ---------------------------------------------------------------------------
export const simpleTextScenario: MockEvent[] = [
  { delay: 0, type: "user_message", content: "你好，请介绍一下自己" },
  { delay: 100, type: "streaming:start" },
  { delay: 200, type: "delta", content: "你好！" },
  { delay: 300, type: "delta", content: "我是一个 AI 助手，" },
  { delay: 400, type: "delta", content: "可以帮你完成各种任务。" },
  { delay: 500, type: "delta", content: "比如写代码、分析数据、" },
  { delay: 600, type: "delta", content: "撰写文档等。有什么可以帮你的吗？" },
  {
    delay: 700,
    type: "response_done",
    content:
      "你好！我是一个 AI 助手，可以帮你完成各种任务。比如写代码、分析数据、撰写文档等。有什么可以帮你的吗？",
  },
  { delay: 800, type: "streaming:stop" },
]

// ---------------------------------------------------------------------------
// Scenario 2: Tool call (single tool, success)
// ---------------------------------------------------------------------------
export const singleToolScenario: MockEvent[] = [
  { delay: 0, type: "user_message", content: "帮我搜索一下最近的新闻" },
  { delay: 100, type: "streaming:start" },
  { delay: 200, type: "delta", content: "好的，让我帮你搜索最近的新闻。\n" },
  {
    delay: 400,
    type: "tool_call_created",
    id: "call_search_1",
    index: 0,
    name: "web_search",
    arguments: JSON.stringify({ query: "最近新闻 2026年3月" }),
  },
  {
    delay: 500,
    type: "response_done",
    content: "好的，让我帮你搜索最近的新闻。\n",
    toolCalls: [
      {
        id: "call_search_1",
        function: {
          name: "web_search",
          arguments: JSON.stringify({ query: "最近新闻 2026年3月" }),
        },
      },
    ],
  },
  {
    delay: 1500,
    type: "tool_result",
    toolCallId: "call_search_1",
    name: "web_search",
    content: JSON.stringify({
      results: [
        { title: "AI 技术突破：新型模型达到人类水平推理能力", url: "https://example.com/1" },
        { title: "全球气候峰会达成新协议", url: "https://example.com/2" },
      ],
    }),
  },
  { delay: 1600, type: "delta", content: "根据搜索结果，" },
  { delay: 1700, type: "delta", content: "以下是最近的热门新闻：\n\n" },
  { delay: 1800, type: "delta", content: "1. **AI 技术突破** - 新型模型达到人类水平推理能力\n" },
  { delay: 1900, type: "delta", content: "2. **全球气候峰会** - 达成新协议\n" },
  {
    delay: 2000,
    type: "response_done",
    content:
      "根据搜索结果，以下是最近的热门新闻：\n\n1. **AI 技术突破** - 新型模型达到人类水平推理能力\n2. **全球气候峰会** - 达成新协议\n",
  },
  { delay: 2100, type: "streaming:stop" },
]

// ---------------------------------------------------------------------------
// Scenario 3: Sub-agent (fork) with interruption
// ---------------------------------------------------------------------------
export const forkInterruptedScenario: MockEvent[] = [
  { delay: 0, type: "user_message", content: "帮我同时分析这三个竞品的市场策略" },
  { delay: 100, type: "streaming:start" },
  { delay: 200, type: "delta", content: "好的，我会派出多个子智能体并行分析三个竞品。\n" },
  // Fork tool calls
  {
    delay: 400,
    type: "tool_call_created",
    id: "call_fork_1",
    index: 0,
    name: "Agent",
    arguments: JSON.stringify({ prompt: "分析竞品 A 的市场策略", description: "分析竞品 A" }),
  },
  {
    delay: 500,
    type: "tool_call_created",
    id: "call_fork_2",
    index: 1,
    name: "Agent",
    arguments: JSON.stringify({ prompt: "分析竞品 B 的市场策略", description: "分析竞品 B" }),
  },
  {
    delay: 600,
    type: "tool_call_created",
    id: "call_fork_3",
    index: 2,
    name: "Agent",
    arguments: JSON.stringify({ prompt: "分析竞品 C 的市场策略", description: "分析竞品 C" }),
  },
  {
    delay: 700,
    type: "response_done",
    content: "好的，我会派出多个子智能体并行分析三个竞品。\n",
    toolCalls: [
      {
        id: "call_fork_1",
        function: {
          name: "Agent",
          arguments: JSON.stringify({ prompt: "分析竞品 A 的市场策略", description: "分析竞品 A" }),
        },
      },
      {
        id: "call_fork_2",
        function: {
          name: "Agent",
          arguments: JSON.stringify({ prompt: "分析竞品 B 的市场策略", description: "分析竞品 B" }),
        },
      },
      {
        id: "call_fork_3",
        function: {
          name: "Agent",
          arguments: JSON.stringify({ prompt: "分析竞品 C 的市场策略", description: "分析竞品 C" }),
        },
      },
    ],
  },
  // Agent starts
  {
    delay: 800,
    type: "agent_start",
    loopName: "fork-compA",
    toolCallId: "call_fork_1",
    description: "分析竞品 A",
  },
  {
    delay: 900,
    type: "agent_start",
    loopName: "fork-compB",
    toolCallId: "call_fork_2",
    description: "分析竞品 B",
  },
  {
    delay: 1000,
    type: "agent_start",
    loopName: "fork-compC",
    toolCallId: "call_fork_3",
    description: "分析竞品 C",
  },
  // Sub-agent A produces some content
  { delay: 1500, type: "delta", content: "竞品 A 采用低价策略，", loopName: "fork-compA" },
  { delay: 1800, type: "delta", content: "主攻下沉市场...", loopName: "fork-compA" },
  // Agent A finishes
  { delay: 2500, type: "agent_end", loopName: "fork-compA", ok: true },
  {
    delay: 2600,
    type: "tool_result",
    toolCallId: "call_fork_1",
    name: "Agent",
    content: "竞品 A 采用低价策略，主攻下沉市场。核心竞争力在于供应链效率。",
  },
  // User interrupts before B and C finish
  { delay: 3000, type: "error", message: "用户中断了执行" },
  { delay: 3100, type: "mark_interrupted" },
  { delay: 3200, type: "streaming:stop" },
]

// ---------------------------------------------------------------------------
// Scenario 4: Reasoning + tool call
// ---------------------------------------------------------------------------
export const reasoningScenario: MockEvent[] = [
  { delay: 0, type: "user_message", content: "解释快速排序算法的时间复杂度" },
  { delay: 100, type: "streaming:start" },
  { delay: 200, type: "reasoning_delta", content: "用户在问快速排序的时间复杂度。" },
  { delay: 400, type: "reasoning_delta", content: "我需要解释最好、平均和最坏情况。" },
  { delay: 600, type: "reasoning_delta", content: "最坏情况是 O(n²)，平均是 O(n log n)。" },
  { delay: 800, type: "delta", content: "## 快速排序时间复杂度\n\n" },
  { delay: 900, type: "delta", content: "| 情况 | 复杂度 |\n|------|--------|\n" },
  { delay: 1000, type: "delta", content: "| 最好 | O(n log n) |\n" },
  { delay: 1100, type: "delta", content: "| 平均 | O(n log n) |\n" },
  { delay: 1200, type: "delta", content: "| 最坏 | O(n²) |\n\n" },
  {
    delay: 1300,
    type: "delta",
    content: "最坏情况发生在每次选取的 pivot 都是当前子数组的最大或最小值时，",
  },
  { delay: 1400, type: "delta", content: "例如对已排序的数组使用首元素作为 pivot。" },
  {
    delay: 1500,
    type: "response_done",
    content:
      "## 快速排序时间复杂度\n\n| 情况 | 复杂度 |\n|------|--------|\n| 最好 | O(n log n) |\n| 平均 | O(n log n) |\n| 最坏 | O(n²) |\n\n最坏情况发生在每次选取的 pivot 都是当前子数组的最大或最小值时，例如对已排序的数组使用首元素作为 pivot。",
    reasoning:
      "用户在问快速排序的时间复杂度。我需要解释最好、平均和最坏情况。最坏情况是 O(n²)，平均是 O(n log n)。",
  },
  { delay: 1600, type: "streaming:stop" },
]

// ---------------------------------------------------------------------------
// All scenarios map
// ---------------------------------------------------------------------------
export const mockScenarios: Record<string, { label: string; events: MockEvent[] }> = {
  simple: { label: "简单文本", events: simpleTextScenario },
  tool: { label: "工具调用", events: singleToolScenario },
  fork_interrupted: { label: "子智能体 + 中断", events: forkInterruptedScenario },
  reasoning: { label: "推理 + 回答", events: reasoningScenario },
}
