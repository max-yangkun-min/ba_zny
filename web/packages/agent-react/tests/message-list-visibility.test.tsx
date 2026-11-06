import { render as rtlRender, screen } from "@testing-library/react"
import { ChatTestProviders } from "./chat/test-harness"
import type { ChatMessage } from "@blade-hq/agent-client"
import { describe, expect, it } from "vitest"
import { MessageList } from "../src/chat/MessageList"

const render = (ui: Parameters<typeof rtlRender>[0]) => rtlRender(ui, { wrapper: ChatTestProviders })

describe("SDK MessageList 常规模式可见性", () => {
  it("实时与历史消息都显示百变包来源和事件正文", () => {
    const message: ChatMessage = { role: "user", content: "法院传票", entry_id: "pack-1", blocks: [
      { type: "text", content: "法院传票" },
      { type: "system_notification", content: { notification_type: "pack:event", title: "来自『案件台』的事件" } },
    ] }
    const { container, rerender } = render(<MessageList messages={[message]} isStreaming sessionId="s1" />)
    expect(container.querySelectorAll("[data-pack-event]")).toHaveLength(1)
    expect(screen.getByText("来自『案件台』的事件")).toBeTruthy()
    expect(screen.getByText("法院传票")).toBeTruthy()
    rerender(<MessageList messages={[{ ...message }]} isStreaming={false} sessionId="s1" />)
    expect(container.querySelectorAll("[data-pack-event]")).toHaveLength(1)
  })
  it("压缩过程和历史记录都不生成卡片或原文", () => {
    const messages: ChatMessage[] = [{
      role: "user", content: "internal-compaction-summary",
      kind: "compaction", entry_id: "cmp-1", status: "streaming",
      compaction: { compaction_id: "cmp-1" },
    }, { role: "assistant", content: "继续处理任务", status: "completed" }]
    const { container, rerender } = render(<MessageList messages={messages} isStreaming sessionId="s1" />)
    expect(container.textContent).not.toMatch(/internal-compaction-summary|压缩|整理/)
    rerender(<MessageList messages={messages.map((message) => ({ ...message, status: "completed" }))} isStreaming={false} sessionId="s1" />)
    expect(container.textContent).not.toMatch(/internal-compaction-summary|压缩|整理/)
    expect(screen.getByText("继续处理任务")).toBeTruthy()
  })
  it("隐藏上下文注入但保留正常回答", () => {
    const messages: ChatMessage[] = [
      {
        role: "assistant",
        content: "",
        entry_id: "context-1",
        kind: "context",
        status: "completed",
        context: {
          context_kind: "agent-instructions",
          context_key: "baseline",
          context_name: "agent-instructions",
          context_order: 100,
          context_action: "published",
          context_revision: "sha256:1",
          display_title: "项目说明",
          display_summary: "这些说明只供智能体理解项目要求。",
          sources: [],
        },
      },
      {
        role: "assistant",
        content: "正常回答正文",
        entry_id: "assistant-1",
        status: "completed",
      },
    ]

    render(<MessageList messages={messages} isStreaming={false} sessionId="session-1" />)

    expect(screen.getByText("正常回答正文")).toBeTruthy()
    expect(screen.queryByText("项目说明")).toBeNull()
    expect(screen.queryByText("这些说明只供智能体理解项目要求。")).toBeNull()
  })
})

it("后台唤醒显示说明卡片，隐藏内部原文和用户操作", () => {
  const content = "<system-notification>bg-secret 日志: /root/private.log</system-notification>"
  const message: ChatMessage = {
    role: "user", content, entry_id: "wake-1",
    blocks: [
      { type: "text", content },
      { type: "system_notification", content: { notification_type: "bg:wakeup" } },
    ],
  }
  const { container, rerender } = render(
    <MessageList messages={[message]} isStreaming sessionId="wake-session" />,
  )
  expect(container.querySelectorAll("[data-background-wakeup]")).toHaveLength(1)
  expect(screen.getByText("助手已自动继续处理结果")).toBeTruthy()
  expect(container.textContent).not.toContain("bg-secret")
  expect(container.querySelector("[data-background-wakeup] button")).toBeNull()
  rerender(<MessageList messages={[{ ...message }]} isStreaming={false} sessionId="wake-session" />)
  expect(container.querySelectorAll("[data-background-wakeup]")).toHaveLength(1)
  rerender(<MessageList messages={[{ ...message, blocks: [] }]} isStreaming={false} sessionId="wake-session" />)
  expect(container.querySelector("[data-background-wakeup]")).toBeNull()
  expect(container.textContent).not.toContain("bg-secret")
})
