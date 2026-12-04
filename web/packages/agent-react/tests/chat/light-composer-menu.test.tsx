// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { LightComposer } from "../../src/chat/LightComposer"
import { ChatTestProviders } from "./test-harness"

vi.mock("../../src/rich-input/lib/skill-suggestions", () => ({
  invalidateSlashSuggestions: vi.fn(),
  getSlashSuggestions: vi.fn().mockResolvedValue([
    { type: "skill", skillId: "unit/report", displayName: "整理报告", description: "整理第一份资料" },
    { type: "skill", skillId: "other/report", displayName: "整理报告", description: "整理第二份资料" },
  ]),
}))

beforeEach(() => vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} })))
afterEach(() => vi.unstubAllGlobals())

it("uses the shared menu for an embedded conversation and sends a structured skill reference", async () => {
  const onSend = vi.fn(async () => true)
  const onToggleMode = vi.fn()
  render(<ChatTestProviders>
    <LightComposer sessionId="embedded" onSend={onSend} onStop={() => {}} isStreaming={false}
      mode="executing" onToggleMode={onToggleMode} />
  </ChatTestProviders>)

  fireEvent.click(screen.getByRole("button", { name: "添加内容" }))
  expect(screen.getByRole("button", { name: "连接器" })).toBeTruthy()
  expect(screen.queryByRole("button", { name: "设备" })).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "添加文件" }))
  expect(screen.getByRole("button", { name: "上传文件" })).toBeTruthy()
  expect(screen.getByRole("button", { name: "上传文件夹" })).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "模式" }))
  fireEvent.click(screen.getByRole("button", { name: "先规划再执行" }))
  expect(onToggleMode).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByRole("button", { name: "添加内容" }))
  fireEvent.click(screen.getByRole("button", { name: "技能" }))
  const skill = await screen.findByRole("button", { name: /整理第一份资料/ })
  await act(async () => fireEvent.click(skill))
  expect(screen.queryByRole("dialog", { name: "技能" })).toBeNull()
  const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "聊天输入" })
  expect(textarea.value).toBe("@整理报告 ")
  await act(async () => fireEvent.keyDown(textarea, { key: "Enter" }))
  await waitFor(() => expect(onSend).toHaveBeenCalledWith("@整理报告", {
    queueWhenRunning: false,
    refs: [{ provider: "skill", id: "unit/report", label: "整理报告" }],
  }))
})

it("retains only one skill reference after deleting one of two equal mentions", async () => {
  const onSend = vi.fn(async () => true)
  render(<ChatTestProviders>
    <LightComposer sessionId="embedded" onSend={onSend} onStop={() => {}} isStreaming={false} />
  </ChatTestProviders>)
  const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "聊天输入" })
  for (const name of [/整理第一份资料/, /整理第二份资料/]) {
    fireEvent.click(screen.getByRole("button", { name: "添加内容" }))
    fireEvent.click(screen.getByRole("button", { name: "技能" }))
    const skill = await screen.findByRole("button", { name })
    await act(async () => fireEvent.click(skill))
    await waitFor(() => expect(document.activeElement).toBe(textarea))
  }
  expect(textarea.value).toBe("@整理报告 @整理报告 ")
  fireEvent.change(textarea, { target: { value: "@整理报告 " } })
  await act(async () => fireEvent.keyDown(textarea, { key: "Enter" }))
  expect(onSend).toHaveBeenCalledExactlyOnceWith("@整理报告", {
    queueWhenRunning: false,
    refs: [{ provider: "skill", id: "unit/report", label: "整理报告" }],
  })
})

it("does not offer sending a skill reference while a reply is running", async () => {
  const onSend = vi.fn(async () => true)
  render(<ChatTestProviders>
    <LightComposer sessionId="embedded" onSend={onSend} onStop={() => {}} isStreaming queueWhileRunning
      mode="executing" onToggleMode={() => {}} />
  </ChatTestProviders>)
  fireEvent.click(screen.getByRole("button", { name: "添加内容" }))
  fireEvent.click(screen.getByRole("button", { name: "技能" }))
  await act(async () => fireEvent.click(await screen.findByRole("button", { name: /整理第一份资料/ })))
  const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "聊天输入" })
  expect(textarea.value).toBe("@整理报告 ")
  await act(async () => fireEvent.keyDown(textarea, { key: "Enter" }))
  expect(onSend).not.toHaveBeenCalled()
})
