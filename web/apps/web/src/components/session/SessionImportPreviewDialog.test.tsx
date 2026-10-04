// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { ImportPreviewDialog } from "./SessionImportPreviewDialog"

it("ignores decoded legacy scenario fields while keeping import controls", () => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  const confirm = vi.fn()
  try {
    act(() => root.render(<ImportPreviewDialog
      fileName="legacy.zip"
      preview={{ user_messages: ["hello"], turn_count: 1, skills: [], scenario: {
        scenario: { name: "legacy custom card" }, init_script: "touch must-not-run",
        preview_urls: ["https://example.invalid/legacy"],
      } }}
      importing={false} onConfirm={confirm} onCancel={vi.fn()}
    />))
    expect(document.body.textContent).toContain("hello")
    expect(document.body.textContent).not.toContain("关联场景")
    expect(document.body.textContent).not.toContain("legacy custom card")
    expect(document.body.textContent).not.toContain("must-not-run")
    const button = [...document.body.querySelectorAll("button")].find((b) => b.textContent === "确认导入")
    expect(button).toBeDefined()
    act(() => button!.click())
    expect(confirm).toHaveBeenCalledOnce()
  } finally {
    act(() => root.unmount())
    container.remove()
  }
})
