import { readFileSync } from "node:fs"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { useState } from "react"
import { describe, expect, it, vi } from "vitest"
import { ChatInput } from "../src/components/ChatInput"
import { ChatSurface } from "../src/components/ChatSurface"

/** 受控包装：把内部 value 状态补上，专注测交互行为。 */
function Harness({
  onSend = () => true,
  onStop = () => {},
  isStreaming = false,
  isStopping = false,
  hasAttachments = false,
  queueWhileRunning = true,
  initial = "",
}: {
  onSend?: (t: string) => boolean | Promise<boolean>
  onStop?: () => void
  isStreaming?: boolean
  isStopping?: boolean
  hasAttachments?: boolean
  queueWhileRunning?: boolean
  initial?: string
}) {
  const [value, setValue] = useState(initial)
  return (
    <ChatInput
      value={value}
      onValueChange={setValue}
      onSend={onSend}
      onStop={onStop}
      isStreaming={isStreaming}
      isStopping={isStopping}
      hasAttachments={hasAttachments}
      queueWhileRunning={queueWhileRunning}
    />
  )
}

describe("ChatInput", () => {
  it("等待服务端确认期间不重复发送或清掉后续编辑", async () => {
    let confirm!: (accepted: boolean) => void
    const onSend = vi.fn(() => new Promise<boolean>((resolve) => { confirm = resolve }))
    render(<Harness initial="第一条" onSend={onSend} />)
    const textarea = screen.getByLabelText<HTMLTextAreaElement>("聊天输入")
    fireEvent.keyDown(textarea, { key: "Enter" })
    fireEvent.keyDown(textarea, { key: "Enter" })
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(textarea.value).toBe("第一条")
    fireEvent.change(textarea, { target: { value: "新草稿" } })
    confirm(true)
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "发送消息" }).disabled).toBe(false))
    expect(textarea.value).toBe("新草稿")
  })

  it("发送失败保留原稿", async () => {
    render(<Harness isStreaming onSend={async () => false} initial="不能丢" />)
    fireEvent.keyDown(screen.getByLabelText("聊天输入"), { key: "Enter" })
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "加入排队" }).disabled).toBe(false))
    expect(screen.getByLabelText<HTMLTextAreaElement>("聊天输入").value).toBe("不能丢")
  })

  it("空闲时 Enter 走 onSend 并清空输入框", async () => {
    const onSend = vi.fn(() => true)
    render(<Harness onSend={onSend} />)

    const textarea = screen.getByLabelText("聊天输入") as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: "  你好  " } })
    fireEvent.keyDown(textarea, { key: "Enter" })

    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend).toHaveBeenCalledWith("你好")
    await waitFor(() => expect(textarea.value).toBe(""))
  })

  it("Shift+Enter 换行不发送", () => {
    const onSend = vi.fn()
    render(<Harness onSend={onSend} />)

    const textarea = screen.getByLabelText("聊天输入")
    fireEvent.change(textarea, { target: { value: "第一行" } })
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true })

    expect(onSend).not.toHaveBeenCalled()
  })

  it("IME 合成期 Enter 不发送，即使浏览器只提供 keyCode=229", () => {
    const onSend = vi.fn()
    render(<Harness onSend={onSend} />)

    const textarea = screen.getByLabelText("聊天输入")
    fireEvent.change(textarea, { target: { value: "候选词" } })
    fireEvent.keyDown(textarea, { key: "Enter", keyCode: 229 })

    expect(onSend).not.toHaveBeenCalled()
  })

  it("空内容不发送", () => {
    const onSend = vi.fn()
    render(<Harness onSend={onSend} />)

    const textarea = screen.getByLabelText("聊天输入")
    fireEvent.keyDown(textarea, { key: "Enter" })

    expect(onSend).not.toHaveBeenCalled()
  })

  it("外部注入的内容（attach/insertText）显示在输入框且可发送", async () => {
    const onSend = vi.fn(() => true)
    render(<Harness onSend={onSend} initial="[选中点位]\n{lng:1}" />)

    const textarea = screen.getByLabelText("聊天输入") as HTMLTextAreaElement
    expect(textarea.value).toContain("选中点位")
    fireEvent.keyDown(textarea, { key: "Enter" })
    expect(onSend).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(textarea.value).toBe(""))
  })

  it("服务端未接受发送时保留输入内容", async () => {
    const onSend = vi.fn(async () => false)
    render(<Harness onSend={onSend} initial="不能丢失的草稿" />)

    const textarea = screen.getByLabelText("聊天输入") as HTMLTextAreaElement
    fireEvent.keyDown(textarea, { key: "Enter" })

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
    expect(textarea.value).toBe("不能丢失的草稿")
  })

  it("运行中 Enter 仍走 onSend：是否排队由服务端按会话状态判定", async () => {
    const onSend = vi.fn(() => true)
    render(<Harness onSend={onSend} isStreaming />)

    const textarea = screen.getByLabelText("聊天输入") as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: "  排队这条  " } })
    fireEvent.keyDown(textarea, { key: "Enter" })

    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend).toHaveBeenCalledWith("排队这条")
    await waitFor(() => expect(textarea.value).toBe(""))
  })

  it("运行中的提交按钮是「加入排队」，点击同样提交", async () => {
    const onSend = vi.fn(() => true)
    render(<Harness onSend={onSend} isStreaming initial="排队内容" />)

    const button = screen.getByRole("button", { name: "加入排队" })
    fireEvent.click(button)

    expect(onSend).toHaveBeenCalledWith("排队内容")
    await waitFor(() => expect(screen.getByLabelText<HTMLTextAreaElement>("聊天输入").value).toBe(""))
  })

  it("停止过程中不能提交", () => {
    const onSend = vi.fn()
    render(<Harness onSend={onSend} isStreaming isStopping initial="排队内容" />)

    fireEvent.click(screen.getByRole("button", { name: "正在停止" }))
    expect(onSend).not.toHaveBeenCalled()
    expect((screen.getByRole<HTMLButtonElement>("button", { name: "加入排队" })).disabled).toBe(true)
  })

  it("附件在场时运行中不能提交（队列条目只存正文）", () => {
    const onSend = vi.fn()
    render(<Harness onSend={onSend} isStreaming hasAttachments initial="带附件的消息" />)

    fireEvent.keyDown(screen.getByLabelText("聊天输入"), { key: "Enter" })

    expect(onSend).not.toHaveBeenCalled()
    expect((screen.getByRole<HTMLButtonElement>("button", { name: "加入排队" })).disabled).toBe(true)
  })

  it("没有队列面板的宿主：运行中不给排队入口，草稿保留", () => {
    const onSend = vi.fn(() => true)
    render(<Harness onSend={onSend} isStreaming queueWhileRunning={false} initial="没有面板" />)

    fireEvent.keyDown(screen.getByLabelText("聊天输入"), { key: "Enter" })

    expect(onSend).not.toHaveBeenCalled()
    expect(screen.queryByRole("button", { name: "加入排队" })).toBeNull()
    expect(screen.getByLabelText<HTMLTextAreaElement>("聊天输入").value).toBe("没有面板")
  })

  it("流式中展示停止按钮并触发 onStop", () => {
    const onStop = vi.fn()
    render(<Harness onStop={onStop} isStreaming />)

    fireEvent.click(screen.getByRole("button", { name: "停止回复" }))
    expect(onStop).toHaveBeenCalledTimes(1)
  })

  it("不再渲染「直接插入 / 排队执行」模式开关", () => {
    render(<Harness />)

    expect(screen.queryByRole("group", { name: "发送方式" })).toBeNull()
    expect(screen.queryByRole("button", { name: "直接插入" })).toBeNull()
    expect(screen.queryByRole("button", { name: "排队执行" })).toBeNull()
  })
})

describe("队列面板占位时输入框与它拼成一条轮廓", () => {
  it("ChatSurface 把 queuePanelVisible 传给输入框（上两角改直角）", () => {
    // 面板比输入框窄，上角留着圆弧会从两侧露出尖角。内置 Web 一直有这条；
    // SDK 侧漏了的话第三方接入方看到的是两个尖角。
    render(
      <ChatSurface
        connection="connected"
        errorMessage={null}
        isStreaming={false}
        isStopping={false}
        onStop={() => {}}
        messages={[]}
        inputText=""
        onInputChange={() => {}}
        onSend={async () => true}
        queuePanel={<div />}
        queuePanelVisible
      />,
    )
    // mergesWithPanelAbove=true 时根节点去掉上内边距（pt-0），与面板相接。
    const input = document.querySelector(".blade-chat-input")
    expect(input?.className ?? "").toContain("pt-0")
  })

  it("面板占位时收起全宽上边框（面板比输入框窄，留着会露出一截横线）", () => {
    render(
      <ChatSurface
        connection="connected"
        errorMessage={null}
        isStreaming={false}
        isStopping={false}
        onStop={() => {}}
        messages={[]}
        inputText=""
        onInputChange={() => {}}
        onSend={async () => true}
        queuePanel={<div />}
        queuePanelVisible
      />,
    )
    // 走内联 CSS 变量而不是 `border-t-0`：style.full.css 里 Tailwind 工具类在
    // `@layer utilities`，而 style.css 的 `.blade-chat-input { border-top }` 没有
    // layer，无 layer 的作者规则无条件赢过分层规则——用工具类在 SDK 接入方那里
    // 压不住这条边。
    const input = document.querySelector(".blade-chat-input") as HTMLElement | null
    expect(input?.style.getPropertyValue("--blade-chat-input-top-border")).toBe("0")
  })

  it("中间夹着暂存内容时不拼轮廓（两张卡片并不挨着）", () => {
    // MCP 应用暂存的内容渲染在队列面板与输入框之间。这时若仍按"面板可见"去掉
    // 圆角，输入框会看起来缺了个角，却没有东西跟它对上。
    //
    // `pending` 是组件内部 state、得靠 MCP 消息注入才能构造，这里直接盯住
    // 判据本身：拼接必须同时要求"面板可见"和"中间没有内容"。
    const source = readFileSync("src/components/ChatSurface.tsx", "utf8")
    expect(source).toContain("(queuePanelVisible ?? queuePanel != null) && currentPending.length === 0")
  })

  it("面板不占位时保持默认（含上内边距）", () => {
    render(
      <ChatSurface
        connection="connected"
        errorMessage={null}
        isStreaming={false}
        isStopping={false}
        onStop={() => {}}
        messages={[]}
        inputText=""
        onInputChange={() => {}}
        onSend={async () => true}
        queuePanel={<div />}
        queuePanelVisible={false}
      />,
    )
    const input = document.querySelector(".blade-chat-input")
    expect(input?.className ?? "").not.toContain("pt-0")
    expect((input as HTMLElement | null)?.style.getPropertyValue("--blade-chat-input-top-border")).toBe("")
  })
})
