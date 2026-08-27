import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import {
  ErrorMessageBlock,
  type ErrorChatMessage,
  type UserChatMessage,
  UserMessageBubble,
} from "../src/components/UserMessageBubble"
import { ChatSurface } from "../src/components/ChatSurface"
import { parseWhatIfPrompt } from "../src/lib/whatif-prompt"

describe("ErrorMessageBlock", () => {
  it("keeps the SDK error layout aligned with the built-in Web", () => {
    const html = renderToStaticMarkup(
      <ErrorMessageBlock
        message={{ role: "error", content: "消息未被服务端接受" } as ErrorChatMessage}
      />,
    )

    expect(html).toContain("justify-start")
    expect(html).toContain("max-w-full")
    expect(html).toContain("overflow-wrap:anywhere")
    expect(html).not.toContain("justify-center")
  })
})

describe("UserMessageBubble canonical 引用消息", () => {
  it("按 canonical 顺序展示引用来源、快照和用户输入", () => {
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

    const html = renderToStaticMarkup(
      <UserMessageBubble message={{ role: "user", content } as UserChatMessage} />,
    )

    expect(html).toContain("重跑自 step 2")
    expect(html).toContain("步骤2 · 文件: 任务一.md")
    expect(html).toContain("任务一正文")
    expect(html).toContain("步骤4 · 结论")
    expect(html).toContain("任务二正文")
    expect(html).toContain("分别按上面的顺序执行")
    expect(html).not.toContain("[引用]")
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

describe("ChatSurface error banner", () => {
  it("hides internal diagnostics on the SDK banner", () => {
    render(
      <ChatSurface
        connection="connected"
        errorMessage="ENOENT: /root/private/workspace/secret.txt"
        messages={[]}
        isStreaming={false}
        isStopping={false}
        inputText=""
        onInputChange={() => {}}
        onSend={async () => true}
        onStop={() => {}}
      />,
    )

    expect(screen.getByText("消息发送失败，请重试。")).toBeTruthy()
    expect(screen.queryByText(/\/root\/private/)).toBeNull()
  })
})
import { render, screen } from "@testing-library/react"
