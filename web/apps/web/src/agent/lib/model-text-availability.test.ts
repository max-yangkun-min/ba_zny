import { describe, expect, it } from "vitest"

import { getInputModalities } from "../components/model/ModelSelector"
import { resolveModelChoice } from "../hooks/use-resolved-model"

describe("model text availability", () => {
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

  it("pins an unavailable historical model but disables sending", () => {
    expect(
      resolveModelChoice({
        activeSessionModel: "image-only",
        preferredModel: null,
        defaultModel: "text-model",
        models: [{ id: "text-model" }],
        isLoading: false,
      }),
    ).toEqual({
      resolvedModel: "image-only",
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
      resolvedModel: "",
      hasAvailableModel: false,
      isLoading: false,
    })
  })
})
