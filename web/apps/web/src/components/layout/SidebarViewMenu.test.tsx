// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { SidebarViewMenu } from "./SidebarViewMenu"

it("滑杆菜单通过子菜单切换 SDK 筛选和显示方式", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const onChange = vi.fn()
  const key = async (element: Element, value: string) => act(async () => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true }))
  })
  const text = (value: string) => [...document.querySelectorAll("[role^=menuitem]")].find((el) => el.textContent?.startsWith(value))!
  try {
    await act(async () => root.render(<SidebarViewMenu view={{ display: "groups", showSdk: false }} onChange={onChange} allExpanded={false} onToggleGroups={vi.fn()} onCreateGroup={vi.fn()} />))
    const trigger = host.querySelector("button")!
    await key(trigger, "ArrowDown")
    await key(text("会话筛选"), "ArrowRight")
    const sdk = text("显示 SDK 会话和文件夹") as HTMLElement
    expect(sdk.getAttribute("aria-checked")).toBe("false")
    await act(async () => sdk.click())
    expect(onChange).toHaveBeenCalledWith({ showSdk: true })
    // Closing returns focus on the next task; reopening before that can close the new menu.
    await act(async () => {
      await vi.waitFor(() => expect(document.activeElement).toBe(trigger))
    })
    await key(trigger, "ArrowDown")
    await key(text("显示方式"), "ArrowRight")
    await act(async () => (text("按时间") as HTMLElement).click())
    expect(onChange).toHaveBeenCalledWith({ display: "time" })
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})
