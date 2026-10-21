// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react"
import { beforeEach, expect, it, vi } from "vitest"
import { composerChannels } from "../../src/chat/runtime/composer-channels"
import { useComposerModel } from "../../src/rich-input/model/use-composer-model"

const fixture = vi.hoisted(() => ({ selectModel: vi.fn(), preferred: vi.fn() }))
vi.mock("../../src/chat/runtime/environment", () => ({
  useChatEnvironment: () => ({ useSessionDetail: true }),
  useChatSessionDetail: () => ({ model: "old" }),
}))
vi.mock("../../src/chat/runtime/session-source", () => ({
  useSessionHandle: () => fixture,
  useSessionSource: () => ({}),
}))
vi.mock("../../src/rich-input/services", () => ({
  useModelPreferences: () => ({ setPreferredModel: fixture.preferred }),
  useModelCatalog: () => ({ models: [{ id: "old" }, { id: "new" }] }),
}))
vi.mock("../../src/rich-input/model/resolve-model", () => ({
  resolveComposerModel: (_: unknown, saved: string, explicit: { model: string } | null) => explicit?.model ?? saved,
  useResolvedModel: (model: string) => ({ resolvedModel: model, hasAvailableModel: true, reasoningLevels: [], isLoading: false }),
  useReasoningLevelPreference: () => ({}),
}))

beforeEach(() => {
  composerChannels.clearModelDraft("s1")
  fixture.selectModel.mockReset()
})

it("applies an existing session selection immediately and blocks another click while saving", async () => {
  let settle!: (ok: boolean) => void
  fixture.selectModel.mockImplementation(() => new Promise<boolean>((resolve) => { settle = resolve }))
  const hook = renderHook(() => useComposerModel("s1"))
  act(() => hook.result.current.selectModel("new"))
  expect(fixture.selectModel).toHaveBeenCalledWith("new")
  expect(hook.result.current.selectedModel).toBe("new")
  expect(hook.result.current.isLoading).toBe(true)
  act(() => hook.result.current.selectModel("old"))
  expect(fixture.selectModel).toHaveBeenCalledTimes(1)
  await act(async () => settle(true))
  expect(hook.result.current.isLoading).toBe(false)
})

it("rolls back an unsuccessful selection to the saved model", async () => {
  fixture.selectModel.mockResolvedValue(false)
  const hook = renderHook(() => useComposerModel("s1"))
  await act(async () => hook.result.current.selectModel("new"))
  expect(hook.result.current.selectedModel).toBe("old")
  expect(composerChannels.getState().modelDrafts.s1).toBeUndefined()
})
