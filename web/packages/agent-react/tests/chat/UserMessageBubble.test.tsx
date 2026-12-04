// @vitest-environment jsdom

import { act } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import type { BladeClient } from "@blade-hq/agent-client"
import { ChatPanel } from "../../src/chat/ChatPanel"
import { ChatCustomizationProvider } from "../../src/chat/customization"
import type { ComposerProps } from "../../src/chat/customization"
import {
  ErrorMessageBlock,
  type ErrorChatMessage,
  type UserChatMessage,
  UserMessageBubble,
} from "../../src/chat/UserMessageBubble"
import { BladeProvider } from "../../src/context"
import { parseWhatIfPrompt } from "../../src/lib/whatif-prompt"
import { registerFakeSession, renderChat, renderChatStatic, resetTestEnvironment, setTestEnvironment } from "./test-harness"

describe("ErrorMessageBlock", () => {
  it("renders send errors left-aligned without reserving a centered column", () => {
    const html = renderToStaticMarkup(
      <ErrorMessageBlock
        message={{ role: "error", content: "消息未被服务端接受" } as ErrorChatMessage}
      />,
    )

    expect(html).toContain("justify-start")
    expect(html).toContain("max-w-full")
    expect(html).toContain("overflow-wrap:anywhere")
    expect(html).not.toContain("justify-center")
    expect(html).not.toContain("max-w-[85%]")
  })
})

describe("UserMessageBubble 引用重跑消息", () => {
  it("按顺序展示引用来源、快照和用户输入", () => {
    const content = [
      "以下消息和 step 产物标记为 deprecated_by_rerun，请基于最新用户假设从 step2 开始完整重新推演，不要复用旧结论。",
      "",
      "[引用]",
      "[步骤2 · 文件: 任务一.md]",
      "任务一正文",
      "[步骤4 · 结论]",
      "任务二正文",
      "",
      "[用户输入]",
      "分别按上面的顺序执行",
    ].join("\n")

    const html = renderChatStatic(<UserMessageBubble message={{ role: "user", content } as UserChatMessage} />)

    expect(html).toContain("重跑自 step 2")
    expect(html).toContain("步骤2 · 文件: 任务一.md")
    expect(html).toContain("任务一正文")
    expect(html).toContain("步骤4 · 结论")
    expect(html).toContain("任务二正文")
    expect(html).toContain("分别按上面的顺序执行")
    expect(html).not.toContain("[引用]")
  })

  it.each(["streaming", "completed"] as const)("%s 重跑消息仍显示本轮明确引用的工作空间资产", (status) => {
    const content = [
      "以下消息和 step 产物标记为 deprecated_by_rerun，请基于最新用户假设从 step2 开始完整重新推演，不要复用旧结论。",
      "",
      "[用户输入]",
      "参考最新报告重新执行",
    ].join("\n")
    const html = renderChatStatic(<UserMessageBubble message={{
      role: "user", content, status,
      topic_asset_refs: [{ topic_id: "topic", path: "报告/本周.md" }],
    } as UserChatMessage} />)
    expect(html).toContain("重跑自 step 2")
    expect(html).toContain("参考最新报告重新执行")
    expect(html).toContain("引用的工作空间资产")
    expect(html).toContain("工作空间资产 · 报告/本周.md")
    expect(html.match(/aria-label="引用的工作空间资产"/g)).toHaveLength(1)
  })

  it("兼容没有用户输入标签的历史引用消息", () => {
    const parsed = parseWhatIfPrompt([
      "以下消息和 step 产物标记为 deprecated_by_rerun，请基于最新用户假设从 step3 开始完整重新推演，不要复用旧结论。",
      "",
      "[引用]",
      "[步骤3 · 结论]",
      "历史快照",
      "",
      "历史用户输入",
    ].join("\n"))

    expect(parsed).toEqual({
      fromStep: 3,
      quotes: [{ stepNumber: 3, label: "结论", snapshot: "历史快照" }],
      userText: "历史用户输入",
    })
  })
})

describe("userMessage 渲染器的边界", () => {
  const message = {
    role: "user",
    content: [
      { type: "text", text: "看图" },
      { type: "file", name: "报表.xlsx", data: "ZGF0YQ==" },
    ],
  } as UserChatMessage

  it("只替换气泡：消息行与附件仍由组件渲染", () => {
    const html = renderChatStatic(
      <ChatCustomizationProvider
        value={{ renderers: { userMessage: () => <div data-testid="custom-bubble">自定义气泡</div> } }}
      >
        <UserMessageBubble message={message} />
      </ChatCustomizationProvider>,
    )

    expect(html).toContain('part="user-row"')
    expect(html).toContain('part="file-card"')
    expect(html).toContain("custom-bubble")
    expect(html).not.toContain("blade-chat-user-bubble")
  })

  it("在自定义正文之外显示技能标签", () => {
    const html = renderChatStatic(
      <ChatCustomizationProvider
        value={{ renderers: { userMessage: () => <div data-testid="custom-bubble">自定义气泡</div> } }}
      >
        <UserMessageBubble message={{
          ...message,
          refs: [{ provider: "skill", id: "org/report", label: "周报" }],
        }} />
      </ChatCustomizationProvider>,
    )
    expect(html).toMatch(/data-skill-id="org\/report"[^>]*>周报<.*data-testid="custom-bubble"/)
  })

  it("不传渲染器时仍渲染默认气泡", () => {
    const html = renderChatStatic(<UserMessageBubble message={message} />)
    expect(html).toContain("blade-chat-user-bubble")
  })
})

describe("ChatPanel 错误横幅", () => {
  it("普通模式不向用户展示内部诊断信息", () => {
    const client = { sessions: { listResultFeedback: () => new Promise<never>(() => {}) } } as unknown as BladeClient
    const Composer = (_props: ComposerProps) => <div />
    setTestEnvironment({ Composer })
    const fake = registerFakeSession("error-banner-session", {
      connection: "connected",
      errorMessage: "ENOENT: /root/private/workspace/secret.txt",
    })
    const container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)
    try {
      act(() =>
        renderChat(
          root,
          <BladeProvider client={client}>
            <ChatPanel sessionId="error-banner-session" />
          </BladeProvider>,
        ),
      )

      expect(container.textContent).toContain("消息发送失败，请重试。")
      expect(container.textContent).not.toContain("/root/private")
    } finally {
      act(() => root.unmount())
      container.remove()
      fake.dispose()
      resetTestEnvironment()
    }
  })
})

describe("sent skill messages", () => {
  it("prefers the saved label over a renamed skill in the catalog", () => {
    const html = renderChatStatic(<BladeProvider client={{} as BladeClient} host={{
      resolveSkillName: () => "新名称",
    }}><UserMessageBubble message={{
      role: "user", content: "@原名称 处理表格",
      refs: [{ provider: "skill", id: "org/report", label: "原名称" }],
    } as UserChatMessage} /></BladeProvider>)
    expect(html).toMatch(/data-skill-id="org\/report"[^>]*>原名称</)
    expect(html).not.toContain("新名称")
  })

  it.each(["streaming", "complete"] as const)("shows the same skill labels in %s messages", (status) => {
    const html = renderChatStatic(<BladeProvider client={{} as BladeClient} host={{
      resolveSkillName: (id) => id === "report" ? "报告技能" : undefined,
    }}><UserMessageBubble message={{
      role: "user", status, content: "请使用 report skill 完成任务\n<skill>chart</skill>制作图表",
    } as UserChatMessage} /></BladeProvider>)
    expect(html).toContain("报告技能")
    expect(html).toContain('data-skill-id="chart"')
    expect(html).toContain("制作图表")
    expect(html).not.toContain("请使用 report")
  })
})
