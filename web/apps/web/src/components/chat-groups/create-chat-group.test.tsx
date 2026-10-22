// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  createChatGroup: vi.fn(),
}))

vi.mock("@/agent", () => ({
  chatGroupsApi: { createChatGroup: mocks.createChatGroup },
}))

import { CreateChatGroupDialog } from "./create-chat-group"

let container: HTMLDivElement
let root: Root

function setInput(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = input instanceof HTMLTextAreaElement
    ? HTMLTextAreaElement.prototype
    : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set
  act(() => {
    setter?.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.clearAllMocks()
  mocks.createChatGroup.mockResolvedValue({ id: "group-1" })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe("创建聊天工作空间", () => {
  it("提交名称和可选指令，并明示指令对全部会话可见", async () => {
    const onOpenChange = vi.fn()
    const onCreated = vi.fn().mockResolvedValue(undefined)
    act(() => {
      root.render(
        <CreateChatGroupDialog
          open
          onOpenChange={onOpenChange}
          onCreated={onCreated}
        />,
      )
    })

    expect(document.body.textContent).toContain("工作空间介绍会提供给协作者在该工作空间下的助手对话作为上下文")
    const name = document.body.querySelector<HTMLInputElement>('input[maxlength="80"]')
    const instructions = document.body.querySelector<HTMLTextAreaElement>("textarea")
    const form = document.body.querySelector<HTMLFormElement>("form")
    if (!name || !instructions || !form) throw new Error("create group form not found")

    setInput(name, "  客户续约  ")
    setInput(instructions, "  所有回复使用中文。  ")
    await act(async () => {
      form.requestSubmit()
    })

    expect(mocks.createChatGroup).toHaveBeenCalledWith({
      name: "客户续约",
      instructions: "所有回复使用中文。",
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onCreated).toHaveBeenCalledOnce()
  })
})
