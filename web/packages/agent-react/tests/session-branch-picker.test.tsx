import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { SessionBranchPicker, type SessionBranchPickerProps } from "../src/components/SessionBranchPicker"

const tree: SessionBranchPickerProps["tree"] = {
  leaf_id: "b",
  nodes: [
    { id: "a", parent_id: null, content: "开始", content_preview: "开始", timestamp: "2026-09-18" },
    { id: "b", parent_id: "a", content: "原分支", content_preview: "原分支", timestamp: "2026-09-18" },
    { id: "c", parent_id: "a", content: "另一分支", content_preview: "另一分支", timestamp: "2026-09-18" },
  ],
}

it("消息回溯与切换完整分支分别传 before 和 turn_end", async () => {
  const checkout = vi.fn().mockResolvedValue(undefined)
  render(<SessionBranchPicker tree={tree} onCheckout={checkout} />)
  fireEvent.click(screen.getByRole("button", { name: "开始" }))
  await waitFor(() => expect(checkout).toHaveBeenCalledWith("a", "before"))
  await waitFor(() => expect((screen.getByRole("button", { name: "开始" }) as HTMLButtonElement).disabled).toBe(false))
  fireEvent.click(screen.getAllByRole("button", { name: "切换到该分支" })[1])
  await waitFor(() => expect(checkout).toHaveBeenCalledWith("c", "turn_end"))
})

it("宿主的运行或只读状态禁止回溯与分支切换", () => {
  const checkout = vi.fn()
  render(<SessionBranchPicker tree={tree} disabled onCheckout={checkout} />)
  for (const button of screen.getAllByRole("button")) {
    expect((button as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(button)
  }
  expect(checkout).not.toHaveBeenCalled()
})

it("切换失败可见且按钮恢复可操作", async () => {
  render(<SessionBranchPicker tree={tree} onCheckout={async () => { throw new Error("切换失败") }} />)
  fireEvent.click(screen.getByRole("button", { name: "开始" }))
  expect((await screen.findByRole("alert")).textContent).toBe("切换失败")
  expect((screen.getByRole("button", { name: "开始" }) as HTMLButtonElement).disabled).toBe(false)
})
