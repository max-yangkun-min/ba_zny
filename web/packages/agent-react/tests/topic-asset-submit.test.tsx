import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { BladeClient } from "@blade-hq/agent-client"
import { BladeProvider } from "../src/context"
import { TopicAssetSubmitDialog, useTopicAssetSubmissionAccess } from "../src/components/TopicAssetSubmitDialog"

afterEach(() => { cleanup(); vi.restoreAllMocks() })
function client(role = "editor", runtime = "sandbox", group: string | null = "g1") {
  return {
    sessions: { getSession: vi.fn(async () => ({ chat_group_id: group, runtime_type: runtime, viewer_role: "owner" })) },
    chatGroups: { list: vi.fn(async () => [{ id: "g1", role }]), listAssets: vi.fn(async () => ({ items: [{ path: "reports/old.md", is_dir: false }] })), submitSessionAsset: vi.fn(async () => ({})) },
  }
}
function Access() {
  const state = useTopicAssetSubmissionAccess("s1")
  return <span>{state.data === undefined ? "loading" : state.data ? "allowed" : "hidden"}</span>
}
describe("shared session-file submission", () => {
  it.each([["viewer", "sandbox", "g1"], ["editor", "daemon", "g1"], ["editor", "sandbox", null]])("hides unavailable access for %s/%s/%s", async (role, runtime, group) => {
    render(<BladeProvider client={client(role!, runtime!, group) as unknown as BladeClient}><Access /></BladeProvider>)
    await waitFor(() => expect(screen.getByText("hidden")).toBeTruthy())
  })

  it("copies to the selected asset folder, retains a failed draft, and permits a deliberate retry", async () => {
    const consoleError = vi.spyOn(console, "error")
    const mock = client()
    mock.chatGroups.submitSessionAsset.mockRejectedValueOnce(new Error("temporarily unavailable"))
    const onSubmitted = vi.fn()
    const onClose = vi.fn()
    render(<BladeProvider client={mock as unknown as BladeClient}><TopicAssetSubmitDialog sessionId="s1" topicId="g1" path="draft/report.md" onClose={onClose} onSubmitted={onSubmitted} /></BladeProvider>)
    await screen.findByRole("option", { name: "reports" })
    expect(consoleError.mock.calls.some((args) => args.some((arg) => typeof arg === "string" && arg.includes("Function components cannot be given refs")))).toBe(false)
    fireEvent.change(screen.getByLabelText("目标文件夹"), { target: { value: "reports" } })
    fireEvent.change(screen.getByLabelText("提交说明"), { target: { value: "Final report" } })
    fireEvent.click(screen.getByRole("button", { name: "提交" }))
    await screen.findByRole("alert")
    expect(mock.chatGroups.submitSessionAsset).toHaveBeenCalledWith({ session_id: "s1", path: "draft/report.md", target_path: "reports/report.md", message: "Final report" })
    expect((screen.getByLabelText("提交说明") as HTMLTextAreaElement).value).toBe("Final report")
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "提交" }))
    await waitFor(() => expect(onSubmitted).toHaveBeenCalledOnce())
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("rechecks a lost role inside the dialog before enabling submit", async () => {
    const mock = client("viewer")
    render(<BladeProvider client={mock as unknown as BladeClient}><TopicAssetSubmitDialog sessionId="s1" topicId="g1" path="a.md" onClose={() => {}} /></BladeProvider>)
    await screen.findByRole("alert")
    expect((screen.getByRole("button", { name: "提交" }) as HTMLButtonElement).disabled).toBe(true)
    expect(mock.chatGroups.submitSessionAsset).not.toHaveBeenCalled()
  })
})
