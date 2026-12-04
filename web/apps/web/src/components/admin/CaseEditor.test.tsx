// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { CaseEditor } from "./CaseEditor"

const { caseWrite, uploadCaseCover } = vi.hoisted(() => ({
  caseWrite: vi.fn(async () => ({ id: "registered", cover_url: null })),
  uploadCaseCover: vi.fn().mockRejectedValueOnce(new Error("无效图片")).mockResolvedValueOnce({}),
}))

vi.mock("@/agent/api/home-cases", () => ({
  caseWrite, uploadCaseCover,
  readCaseSource: async () => ({ prompt: "写报告", skills: [], files: [] }),
}))
vi.mock("@/agent/api/sessions", () => ({
  listSessionsPaginated: async () => ({
    items: [{ id: "source", status: "completed", intent: "报告案例" }], total: 1,
  }),
}))
vi.mock("@/agent/api/skills", () => ({ listStoreSkills: async () => ({ ok: true, skills: [] }) }))
vi.mock("../home/CaseCover", () => ({ CaseCover: () => null }))

it("keeps the saved case open after a cover failure and retries on the same case", async () => {
  const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  const previous = environment.IS_REACT_ACT_ENVIRONMENT
  environment.IS_REACT_ACT_ENVIRONMENT = true
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  const client = new QueryClient()
  const onClose = vi.fn()
  const select = () => document.querySelector<HTMLSelectElement>("form select")!
  const button = (text: string) => [...document.querySelectorAll("form button")]
    .find((element) => element.textContent === text) as HTMLButtonElement
  const waitFor = (assertions: () => void) => vi.waitFor(async () => {
    await act(async () => {})
    assertions()
  })

  try {
    await act(async () => {
      root.render(<QueryClientProvider client={client}><CaseEditor onClose={onClose} onSaved={async () => {}} /></QueryClientProvider>)
    })
    await waitFor(() => expect(select().options).toHaveLength(2))
    await act(async () => {
      select().value = "source"
      select().dispatchEvent(new Event("change", { bubbles: true }))
    })
    await waitFor(() => expect(button("填入原对话提示词和技能")).toBeDefined())
    const cover = new File(["png"], "cover.png", { type: "image/png" })
    await act(async () => {
      button("填入原对话提示词和技能").click()
      const input = document.querySelector<HTMLInputElement>('form input[type="file"]')!
      Object.defineProperty(input, "files", { value: [cover] })
      input.dispatchEvent(new Event("change", { bubbles: true }))
    })
    await act(async () => button("保存案例").click())
    await waitFor(() => {
      expect(document.querySelector('[role="alert"]')?.textContent).toBe("案例已保存，封面上传失败，可重新上传")
      expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe("编辑案例")
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(caseWrite).toHaveBeenNthCalledWith(1, "", "POST", expect.objectContaining({ session_id: "source" }))

    await act(async () => button("保存案例").click())
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(caseWrite).toHaveBeenNthCalledWith(2, "/registered", "PUT", expect.objectContaining({ prompt: "写报告" }))
    expect(uploadCaseCover.mock.calls).toEqual([["registered", cover], ["registered", cover]])
  } finally {
    await act(async () => root.unmount())
    client.clear()
    container.remove()
    environment.IS_REACT_ACT_ENVIRONMENT = previous
  }
})
