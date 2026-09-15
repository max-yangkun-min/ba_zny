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

describe("userMessage 渲染器的边界", () => {
  const message = {
    role: "user",
    content: [
      { type: "text", text: "看图" },
      { type: "file", name: "报表.xlsx", data: "ZGF0YQ==" },
    ],
  } as UserChatMessage

  it("只替换气泡：消息行与附件仍由 SDK 渲染", () => {
    // 行容器是消息顶置（PinLatestUserMessage）的选择器，替换掉它新消息就不会被顶到顶部。
    const html = renderToStaticMarkup(
      <UserMessageBubble
        message={message}
        renderers={{ userMessage: () => <div data-testid="custom-bubble">自定义气泡</div> }}
      />,
    )

    expect(html).toContain('part="user-row"')
    expect(html).toContain('part="file-card"')
    expect(html).toContain("custom-bubble")
    expect(html).not.toContain("blade-chat-user-bubble")
  })

  it("不传渲染器时仍渲染默认气泡", () => {
    const html = renderToStaticMarkup(<UserMessageBubble message={message} />)
    expect(html).toContain("blade-chat-user-bubble")
  })
})

describe("canonical 引用消息的气泡钩子", () => {
  const canonical = {
    role: "user",
    content: [
      "以下消息和 step 产物标记为 deprecated_by_rerun，请基于最新用户假设从 step2 开始完整重新推演，不要复用旧结论。",
      "",
      "[引用]",
      "[步骤2 · 文件: 任务一.md]",
      "任务一正文",
      "",
      "[用户输入]",
      "重跑",
    ].join("\n"),
  } as UserChatMessage

  it("与普通用户气泡用同一套锚点、part 与 classNames 槽位", () => {
    const html = renderToStaticMarkup(
      <UserMessageBubble message={canonical} classNames={{ userBubble: "my-bubble" }} />,
    )

    expect(html).toContain('part="user-bubble"')
    expect(html).toContain("blade-chat-user-bubble")
    expect(html).toContain("my-bubble")
  })

  it("自定义气泡直接替掉气泡，和普通消息同一层结构", () => {
    const html = renderToStaticMarkup(
      <UserMessageBubble
        message={canonical}
        classNames={{ userBubble: "my-bubble" }}
        renderers={{ userMessage: () => <div data-testid="custom-bubble">自定义</div> }}
      />,
    )

    expect(html).toContain("custom-bubble")
    // 自定义内容不再被套上 SDK 的气泡壳：否则同一份内容会因为"是不是 canonical"
    // 而多出默认边框、槽位类与 part
    expect(html).not.toContain("blade-chat-user-bubble")
    expect(html).not.toContain('part="user-bubble"')
  })
})
