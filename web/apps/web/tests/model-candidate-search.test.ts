import { describe, expect, it } from "vitest"

import { filterModelCandidates } from "../src/components/settings/model-candidate-search"

describe("filterModelCandidates", () => {
  const models = ["openai/gpt-5.4", "anthropic/claude-sonnet-4", "Qwen/Qwen3.5-Plus"]

  it("returns every candidate when the search is empty", () => {
    expect(filterModelCandidates(models, "  ")).toEqual(models)
  })

  it("matches model names without case sensitivity", () => {
    expect(filterModelCandidates(models, "qWEN3.5")).toEqual(["Qwen/Qwen3.5-Plus"])
  })

  it("returns no candidates when nothing matches", () => {
    expect(filterModelCandidates(models, "deepseek")).toEqual([])
  })
})
