// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { TopicTextPreview } from "./TopicTextPreview"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it("大日志只挂载当前页，翻页后仍能添加末行内容", async () => {
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  const onReference = vi.fn()
  const text = `${"x\n".repeat(200000)}最后一行`
  try {
    await act(async () => root.render(<TopicTextPreview text={text} onReference={onReference} />))
    expect(container.querySelectorAll("pre")).toHaveLength(500)
    const next = () => Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "下一页")!
    await act(async () => next().click())
    expect(container.querySelectorAll("pre")).toHaveLength(500)
    await act(async () => root.render(<TopicTextPreview text={`${"x\n".repeat(1000)}最后一行`} onReference={onReference} />))
    await act(async () => next().click())
    expect(container.querySelectorAll("pre")).toHaveLength(1)
    expect(container.querySelector("pre")?.textContent).toBe("最后一行")
    await act(async () => Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "添加到对话")!.click())
    expect(onReference).toHaveBeenCalledWith("最后一行")
  } finally {
    act(() => root.unmount())
    container.remove()
  }
})
