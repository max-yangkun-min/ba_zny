import { fireEvent, render, screen } from "@testing-library/react"
import { expect, it } from "vitest"
import { ContextAttachmentPills } from "../src/chat/ContextAttachmentPills"
import type { ContextAttachment } from "@blade-hq/agent-client"

it("hides removal controls and their expanded details without changing the source attachments", () => {
  const removed: ContextAttachment = { id: "pa:whiteboard", label: "Whiteboard", content: "", action: "remove" }
  const readable: ContextAttachment = { id: "reference", label: "参考资料", content: "实际参考正文" }
  const restored: ContextAttachment = { id: "source", label: "输入来源", content: "网页来源", action: "restore", update_format: "diff" }
  const attachments = [removed, readable, restored]
  const original = JSON.parse(JSON.stringify(attachments))
  const { container, rerender } = render(<ContextAttachmentPills attachments={attachments} />)
  expect(screen.queryByRole("button", { name: "Whiteboard" })).toBeNull()
  expect(screen.getByRole("button", { name: "参考资料" })).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "输入来源" }))
  expect(screen.getByText("网页来源")).toBeTruthy()

  // Persisted history supplies the same actions and uses the same display rule.
  rerender(<ContextAttachmentPills attachments={JSON.parse(JSON.stringify(attachments))} />)
  expect(screen.queryByRole("button", { name: "Whiteboard" })).toBeNull()
  expect(screen.getByText("网页来源")).toBeTruthy()
  rerender(<ContextAttachmentPills attachments={[readable, { id: restored.id, label: restored.label, content: "", action: "remove" }]} />)
  expect(screen.queryByText("网页来源")).toBeNull()
  expect(screen.queryByRole("button", { name: "输入来源" })).toBeNull()
  rerender(<ContextAttachmentPills attachments={[removed]} />)
  expect(container.innerHTML).toBe("")
  expect(attachments).toEqual(original)
})

it("shows frozen readable details only after expanding and marks unavailable artifacts", () => {
  const attachments = [{ id: "internal-receipt", label: "近一周大模型混战 HTML", content: "状态：已完成\n验证完成。", data: { taskId: "private-id" }, files: [{ name: "周报.html" }] }]
  const { container, rerender } = render(<ContextAttachmentPills attachments={attachments} />)
  expect(container.textContent).not.toContain("private-id")
  expect(container.textContent).not.toContain("验证完成")
  fireEvent.click(screen.getByRole("button", { name: "近一周大模型混战 HTML" }))
  expect(container.textContent).toContain("验证完成")
  expect((screen.getByRole("button", { name: "周报.html · 文件不可用" }) as HTMLButtonElement).disabled).toBe(true)
  rerender(<ContextAttachmentPills attachments={JSON.parse(JSON.stringify(attachments))} />)
  expect(container.textContent).toContain("状态：已完成")
  expect(container.textContent).not.toContain("private-id")
})

it("reads files through the SDK identity and shows unavailable on permission failure", async () => {
  const { BladeClient } = await import("@blade-hq/agent-client")
  const { BladeProvider } = await import("../src/context")
  const calls: Array<{ url: string; token: string | null }> = []
  const client = new BladeClient({ baseUrl: "https://blade.example", token: "current-owner", fetchImpl: async (input, init) => {
    calls.push({ url: String(input), token: new Headers(init?.headers).get("Authorization") })
    return new Response("not allowed", { status: 403 })
  } })
  render(<BladeProvider client={client}><ContextAttachmentPills attachments={[{ id: "r", label: "文件资料", content: "保留历史摘要", files: [{ name: "结果.html", session_id: "other-session", path: "结果.html" }] }]} /></BladeProvider>)
  fireEvent.click(screen.getByRole("button", { name: "文件资料" }))
  fireEvent.click(screen.getByRole("button", { name: "结果.html" }))
  expect(await screen.findByText("结果.html · 文件不可用")).toBeTruthy()
  expect(calls).toEqual([{ url: `https://blade.example/api/sessions/other-session/files/${encodeURIComponent("结果.html")}`, token: "Bearer current-owner" }])
})
