import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { useState } from "react"
import { describe, expect, it, vi } from "vitest"
import { ChatInput } from "../src/components/ChatInput"

/** 受控包装：把内部 value 状态补上，专注测交互行为。 */
function Harness({
  onSend = () => true,
  onAppend,
  onStop = () => {},
  isStreaming = false,
  isStopping = false,
  hasAttachments = false,
  initial = "",
}: {
  onSend?: (t: string) => boolean | Promise<boolean>
  onAppend?: (t: string) => boolean | undefined | Promise<boolean>
  onStop?: () => void
  isStreaming?: boolean
  isStopping?: boolean
  hasAttachments?: boolean
  initial?: string
}) {
  const [value, setValue] = useState(initial)
  return (
    <ChatInput
      value={value}
      onValueChange={setValue}
      onSend={onSend}
      onAppend={onAppend}
      onStop={onStop}
      isStreaming={isStreaming}
      isStopping={isStopping}
      hasAttachments={hasAttachments}
    />
  )
}

describe("ChatInput", () => {
  it("入队等待确认时不重复发送或清掉后续编辑", async () => {
    let confirm!: (accepted: boolean) => void
    const onAppend = vi.fn(() => new Promise<boolean>((resolve) => { confirm = resolve }))
    render(<Harness isStreaming onAppend={onAppend} initial="第一条" />)
    const textarea = screen.getByLabelText<HTMLTextAreaElement>("聊天输入")
    fireEvent.keyDown(textarea, { key: "Enter" })
    fireEvent.keyDown(textarea, { key: "Enter" })
    expect(onAppend).toHaveBeenCalledTimes(1)
    expect(textarea.value).toBe("第一条")
    fireEvent.change(textarea, { target: { value: "新草稿" } })
    confirm(true)
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "加入排队" }).disabled).toBe(false))
    expect(textarea.value).toBe("新草稿")
  })

  it("入队失败保留原稿", async () => {
    render(<Harness isStreaming onAppend={async () => false} initial="不能丢" />)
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

  it("运行中 Enter 走 onAppend 入队，不调用 onSend", async () => {
    const onSend = vi.fn(() => true)
    const onAppend = vi.fn()
    render(<Harness onSend={onSend} onAppend={onAppend} isStreaming />)

    const textarea = screen.getByLabelText("聊天输入") as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: "  排队这条  " } })
    fireEvent.keyDown(textarea, { key: "Enter" })

    expect(onAppend).toHaveBeenCalledTimes(1)
    expect(onAppend).toHaveBeenCalledWith("排队这条")
    expect(onSend).not.toHaveBeenCalled()
    await waitFor(() => expect(textarea.value).toBe(""))
  })

  it("运行中的提交按钮是「加入排队」，点击同样入队", async () => {
    const onAppend = vi.fn()
    render(<Harness onAppend={onAppend} isStreaming initial="排队内容" />)

    const button = screen.getByRole("button", { name: "加入排队" })
    fireEvent.click(button)

    expect(onAppend).toHaveBeenCalledWith("排队内容")
    await waitFor(() => expect(screen.getByLabelText<HTMLTextAreaElement>("聊天输入").value).toBe(""))
  })

  it("运行中没有入队通道时不能提交", () => {
    const onSend = vi.fn(() => true)
    render(<Harness onSend={onSend} isStreaming initial="发不出去" />)

    const textarea = screen.getByLabelText("聊天输入")
    fireEvent.keyDown(textarea, { key: "Enter" })

    expect(onSend).not.toHaveBeenCalled()
    expect((screen.getByRole<HTMLButtonElement>("button", { name: "加入排队" })).disabled).toBe(true)
  })

  it("停止过程中不能排队", () => {
    const onAppend = vi.fn()
    render(<Harness onAppend={onAppend} isStreaming isStopping initial="排队内容" />)

    fireEvent.click(screen.getByRole("button", { name: "正在停止" }))
    expect(onAppend).not.toHaveBeenCalled()
    expect((screen.getByRole<HTMLButtonElement>("button", { name: "加入排队" })).disabled).toBe(true)
  })

  it("附件在场时运行中不允许排队", () => {
    const onAppend = vi.fn()
    render(<Harness onAppend={onAppend} isStreaming hasAttachments initial="带附件的消息" />)

    fireEvent.keyDown(screen.getByLabelText("聊天输入"), { key: "Enter" })

    expect(onAppend).not.toHaveBeenCalled()
    expect((screen.getByRole<HTMLButtonElement>("button", { name: "加入排队" })).disabled).toBe(true)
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
