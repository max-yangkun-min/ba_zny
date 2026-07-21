import { fireEvent, render, screen } from "@testing-library/react"
import { useState } from "react"
import { describe, expect, it, vi } from "vitest"
import { ChatInput } from "../src/components/ChatInput"

/** 受控包装：把内部 value 状态补上，专注测交互行为。 */
function Harness({
  onSend = () => {},
  onStop = () => {},
  isStreaming = false,
  initial = "",
}: {
  onSend?: (t: string) => void
  onStop?: () => void
  isStreaming?: boolean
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
    />
  )
}

describe("ChatInput", () => {
  it("Enter 触发发送并清空输入框", () => {
    const onSend = vi.fn()
    render(<Harness onSend={onSend} />)

    const textarea = screen.getByLabelText("聊天输入") as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: "  你好  " } })
    fireEvent.keyDown(textarea, { key: "Enter" })

    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend).toHaveBeenCalledWith("你好")
    expect(textarea.value).toBe("")
  })

  it("Shift+Enter 换行不发送", () => {
    const onSend = vi.fn()
    render(<Harness onSend={onSend} />)

    const textarea = screen.getByLabelText("聊天输入")
    fireEvent.change(textarea, { target: { value: "第一行" } })
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true })

    expect(onSend).not.toHaveBeenCalled()
  })

  it("空内容不发送", () => {
    const onSend = vi.fn()
    render(<Harness onSend={onSend} />)

    const textarea = screen.getByLabelText("聊天输入")
    fireEvent.keyDown(textarea, { key: "Enter" })

    expect(onSend).not.toHaveBeenCalled()
  })

  it("外部注入的内容（attach/insertText）显示在输入框且可发送", () => {
    const onSend = vi.fn()
    render(<Harness onSend={onSend} initial="[选中点位]\n{lng:1}" />)

    const textarea = screen.getByLabelText("聊天输入") as HTMLTextAreaElement
    expect(textarea.value).toContain("选中点位")
    fireEvent.keyDown(textarea, { key: "Enter" })
    expect(onSend).toHaveBeenCalledTimes(1)
  })

  it("流式中展示停止按钮并触发 onStop", () => {
    const onStop = vi.fn()
    render(<Harness onStop={onStop} isStreaming />)

    fireEvent.click(screen.getByRole("button", { name: "停止回复" }))
    expect(onStop).toHaveBeenCalledTimes(1)
  })
})
