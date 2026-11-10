import { describe, expect, it } from "vitest"

import { composerChannels } from "../../src/chat/runtime/composer-channels"
import { resolveComposerModel, resolveModelChoice } from "../../src/rich-input/model/resolve-model"
import { getInputModalities } from "../../src/rich-input/ModelSelector"

describe("model text availability", () => {
  it("uses an explicit selector choice for an immediate send snapshot", () => {
    expect(
      resolveComposerModel("session-1", "removed-model", {
        sessionId: "session-1",
        model: "available-model",
      }),
    ).toBe("available-model")
  })

  it("keeps the persisted model when the selector was only expanded", () => {
    expect(resolveComposerModel("session-1", "removed-model", null)).toBe("removed-model")
  })

  it("does not leak a previous session's selector draft", () => {
    expect(
      resolveComposerModel("session-2", "session-2-model", {
        sessionId: "session-1",
        model: "session-1-draft",
      }),
    ).toBe("session-2-model")
  })

  it("shares a pending model choice between composers for the same session", () => {
    const sessionId = "shared-session"
    const store = composerChannels
    store.setModelDraft(sessionId, "available-model")

    const pendingModel = composerChannels.getState().modelDrafts[sessionId]
    expect(
      resolveComposerModel(sessionId, "removed-model", {
        sessionId,
        model: pendingModel,
      }),
    ).toBe("available-model")

    store.clearSession(sessionId)
    expect(composerChannels.getState().modelDrafts[sessionId]).toBe("available-model")
    store.clearModelDraft(sessionId)
    expect(composerChannels.getState().modelDrafts[sessionId]).toBeUndefined()
  })

  it("does not invent text support for an explicit empty modality list", () => {
    expect(
      getInputModalities({
        id: "image-only",
        label: "Image only",
        inputModalities: [],
        supportsImage: false,
      }),
    ).toEqual([])
  })

  it("keeps the legacy text fallback only when modalities are absent", () => {
    expect(
      getInputModalities({
        id: "legacy",
        label: "Legacy",
        supportsImage: false,
      }),
    ).toEqual(["text"])
  })

  it("keeps an available session model selected", () => {
    expect(
      resolveModelChoice({
        activeSessionModel: "session-model",
        preferredModel: null,
        defaultModel: "text-model",
        models: [{ id: "session-model" }, { id: "text-model" }],
        isLoading: false,
      }),
    ).toEqual({
      resolvedModel: "session-model",
      hasAvailableModel: true,
      isLoading: false,
    })
  })

  it("requires a new choice instead of replacing an unavailable session model", () => {
    expect(
      resolveModelChoice({
        activeSessionModel: "localds/deepseek-v4-flash-0731",
        preferredModel: "preferred-model",
        defaultModel: "default-model",
        models: [
          { id: "preferred-model" },
          { id: "default-model" },
        ],
        isLoading: false,
      }),
    ).toEqual({
      resolvedModel: "localds/deepseek-v4-flash-0731",
      hasAvailableModel: false,
      isLoading: false,
    })
  })

  it("reports no available model when both session and default models are unavailable", () => {
    expect(
      resolveModelChoice({
        activeSessionModel: "unavailable-model",
        preferredModel: "other-model",
        defaultModel: "missing-default",
        models: [{ id: "other-model" }],
        isLoading: false,
      }),
    ).toEqual({
      resolvedModel: "unavailable-model",
      hasAvailableModel: false,
      isLoading: false,
    })
  })

  it("reports no available model when the text chat catalog is empty", () => {
    expect(
      resolveModelChoice({
        activeSessionModel: null,
        preferredModel: "image-only",
        defaultModel: "",
        models: [],
        isLoading: false,
      }),
    ).toEqual({
      resolvedModel: "image-only",
      hasAvailableModel: false,
      isLoading: false,
    })
  })
})
