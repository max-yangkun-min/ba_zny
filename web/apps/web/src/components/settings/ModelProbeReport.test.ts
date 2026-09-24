import type { ProbeReport } from "@/agent"
import { describe, expect, it } from "vitest"
import {
  buildProbeDraftPatch,
  buildImmediateProbeApplyRequest,
  buildProbeSuggestions,
  hasPendingProbeStart,
  probeChatAvailability,
  probeReportMatchesModel,
  requestAsCurl,
  shouldRecordReasoningCapability,
  shouldShowProbeProgress,
  shouldPersistProbeImmediately,
} from "./model-probe-logic"

const report = { model: "model-a" } as ProbeReport

describe("probeReportMatchesModel", () => {
  it("accepts a report produced for the current model", () => {
    expect(probeReportMatchesModel(report, "model-a")).toBe(true)
  })

  it("rejects missing and stale reports", () => {
    expect(probeReportMatchesModel(report, "model-b")).toBe(false)
    expect(probeReportMatchesModel(null, "model-a")).toBe(false)
  })
})

describe("shouldShowProbeProgress", () => {
  it("never covers a completed report with a stale preparing state", () => {
    expect(shouldShowProbeProgress(report, true, null)).toBe(false)
    expect(shouldShowProbeProgress(report, false, "stale-run")).toBe(false)
  })

  it("shows progress while a new run is starting or polling", () => {
    expect(shouldShowProbeProgress(null, true, null)).toBe(true)
    expect(shouldShowProbeProgress(null, false, "run-1")).toBe(true)
  })
})

describe("hasPendingProbeStart", () => {
  it("does not replay a start request already present when the component mounts", () => {
    expect(hasPendingProbeStart(3, 3)).toBe(false)
  })

  it("handles a newly incremented start request once", () => {
    expect(hasPendingProbeStart(4, 3)).toBe(true)
  })
})

describe("shouldPersistProbeImmediately", () => {
  it("keeps any report with suggestions as an unsaved form draft", () => {
    expect(shouldPersistProbeImmediately(1)).toBe(false)
    expect(shouldPersistProbeImmediately(3)).toBe(false)
  })

  it("records a completed probe only when there are no suggestions", () => {
    expect(shouldPersistProbeImmediately(0)).toBe(true)
  })
})

describe("shouldRecordReasoningCapability", () => {
  it("records a conclusive result even when it matches the current value", () => {
    expect(shouldRecordReasoningCapability(true, new Set(), false)).toBe(true)
  })

  it("requires selecting a changed reasoning suggestion", () => {
    expect(shouldRecordReasoningCapability(false, new Set(), true)).toBeUndefined()
    expect(
      shouldRecordReasoningCapability(false, new Set(["supports_reasoning"]), true),
    ).toBe(true)
  })

  it("does not record an inconclusive result", () => {
    expect(shouldRecordReasoningCapability(null, new Set(), false)).toBeUndefined()
  })
})

describe("buildImmediateProbeApplyRequest", () => {
  it("persists the detected map when it already matches the displayed dialect map", () => {
    const detected = {
      model: "model-a",
      suggested_dialect: "openrouter",
      suggested_config: { supports_reasoning: true },
      results: [],
      warnings: [],
    } as unknown as ProbeReport

    expect(
      buildImmediateProbeApplyRequest(detected, "provider:model-a", {
        openrouter: { high: "high", xhigh: null },
      }),
    ).toMatchObject({
      model_id: "provider:model-a",
      supports_reasoning: true,
      reasoning_effort_map: { high: "high", xhigh: null },
    })
  })
})

describe("buildProbeDraftPatch", () => {
  it("keeps a detected reasoning map when other settings still need changes", () => {
    const detected = {
      model: "model-a",
      suggested_dialect: "openrouter",
      suggested_config: {
        supports_reasoning: true,
        max_tokens_field: "max_tokens",
        reasoning_effort_map: { high: "high", xhigh: null },
      },
      results: [],
      warnings: [],
    } as unknown as ProbeReport
    const dialectReasoningMaps = {
      openrouter: { high: "high", xhigh: null },
    }
    const suggestions = buildProbeSuggestions(
      detected,
      {
        dialect: "openrouter",
        maxTokensField: "max_completion_tokens",
        sendToolChoice: true,
        supportsText: true,
        supportsVision: false,
        supportsReasoning: true,
        supportsStreamUsage: true,
        reasoningEffortMap: dialectReasoningMaps.openrouter,
      },
      dialectReasoningMaps,
    )

    expect(suggestions.map((suggestion) => suggestion.id)).toEqual(["max_tokens_field"])
    expect(
      buildProbeDraftPatch(
        detected,
        new Set(suggestions.map((suggestion) => suggestion.id)),
        suggestions,
        dialectReasoningMaps,
      ),
    ).toMatchObject({
      maxTokensField: "max_tokens",
      reasoningEffortMap: { high: "high", xhigh: "" },
    })
  })
})

describe("probeChatAvailability", () => {
  it("does not mark a model available while required chat fixes remain unapplied", () => {
    const detected = {
      model: "model-a",
      suggested_config: {
        chat_availability: "available",
        max_tokens_field: "max_completion_tokens",
        supports_stream_usage: false,
      },
      results: [],
    } as unknown as ProbeReport
    const suggestions = buildProbeSuggestions(detected, {
      dialect: "default",
      maxTokensField: "max_tokens",
      sendToolChoice: true,
      supportsText: true,
      supportsVision: false,
      supportsStreamUsage: true,
      reasoningEffortMap: {},
    })

    expect(probeChatAvailability(detected, new Set(), suggestions)).toBeUndefined()
    expect(
      probeChatAvailability(
        detected,
        new Set(["max_tokens_field", "supports_stream_usage"]),
        suggestions,
      ),
    ).toBe("available")
  })
})

describe("requestAsCurl", () => {
  it("creates Postman-importable curl from the real probe request", () => {
    const value = requestAsCurl({
      method: "POST",
      url: "https://example.test/v1/chat/completions",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer {{API_KEY}}",
      },
      body: { model: "model-a", messages: [{ role: "user", content: "ok" }] },
    })

    expect(value).toContain("curl --request POST")
    expect(value).toContain("--url 'https://example.test/v1/chat/completions'")
    expect(value).toContain("Authorization: Bearer {{API_KEY}}")
    expect(value).toContain("\"model\":\"model-a\"")
  })
})

describe("buildProbeSuggestions", () => {
  it("uses the thinking probe as the source of reasoning capability", () => {
    const detected = {
      model: "model-a",
      suggested_dialect: "openrouter",
      suggested_config: {
        supports_reasoning: true,
        reasoning_effort_map: { high: "high", xhigh: null },
      },
      results: [
        {
          id: "thinking_format",
          title: "思考格式",
          status: "pass",
          conclusion: "开启后返回推理",
          suggests: { supports_reasoning: true },
        },
      ],
    } as unknown as ProbeReport

    expect(
      buildProbeSuggestions(detected, {
        dialect: "",
        maxTokensField: "max_tokens",
        sendToolChoice: true,
        supportsText: true,
        supportsVision: false,
        supportsReasoning: false,
        supportsStreamUsage: true,
        reasoningEffortMap: {},
      }).map((item) => item.id),
    ).toEqual(["dialect", "reasoning_effort_map", "supports_reasoning"])
  })

  it("suggests restoring text input after a successful text completion probe", () => {
    const detected = {
      model: "model-a",
      suggested_dialect: "",
      suggested_config: { supports_text: true },
      results: [
        {
          id: "basic_completion",
          title: "基础补全",
          status: "pass",
          conclusion: "流式补全可用",
          suggests: { supports_text: true },
        },
      ],
    } as unknown as ProbeReport

    const suggestions = buildProbeSuggestions(detected, {
      dialect: "default",
      maxTokensField: "max_completion_tokens",
      sendToolChoice: true,
      supportsText: false,
      supportsVision: false,
      supportsStreamUsage: true,
      reasoningEffortMap: {},
    })

    expect(suggestions).toHaveLength(1)
    expect(suggestions[0]).toMatchObject({
      id: "supports_text",
      label: "文本输入能力",
      before: false,
      after: true,
    })
  })

  it("only returns evidence-backed values that differ from the current form", () => {
    const detected = {
      model: "model-a",
      base_url: "https://example.test/v1",
      strict_backend: true,
      suggested_dialect: "openrouter",
      suggested_config: {
        max_tokens_field: "max_tokens",
        supports_tool_choice: false,
        supports_vision: true,
      },
      results: [
        {
          id: "thinking_format",
          title: "思考格式",
          status: "pass",
          conclusion: "开关对照验证通过",
          detail: "",
          request: null,
          response: null,
          suggests: { thinking_request_format: "openrouter_reasoning" },
        },
      ],
      warnings: [],
      credential: "平台固定密钥",
    } as ProbeReport

    expect(
      buildProbeSuggestions(detected, {
        dialect: "default",
        maxTokensField: "max_completion_tokens",
        sendToolChoice: false,
        supportsText: true,
        supportsVision: true,
        supportsStreamUsage: true,
        reasoningEffortMap: {},
      }).map((item) => item.id),
    ).toEqual(["dialect", "max_tokens_field"])
  })

  it("suggests restoring dialect defaults when explicit mappings override them", () => {
    const detected = {
      model: "model-a",
      suggested_dialect: "openrouter",
      suggested_config: {},
      results: [],
    } as unknown as ProbeReport

    expect(
      buildProbeSuggestions(
        detected,
        {
          dialect: "openrouter",
          maxTokensField: "max_completion_tokens",
          sendToolChoice: true,
          supportsText: true,
          supportsVision: false,
          supportsStreamUsage: true,
          reasoningEffortMap: { high: null, max: null },
        },
        { openrouter: { high: "high", max: "high" } },
      ).map((item) => item.id),
    ).toEqual(["reasoning_effort_map"])
  })

  it("suggests an explicit map when the detected model cannot turn thinking off", () => {
    const detected = {
      model: "model-a",
      suggested_dialect: "openrouter",
      suggested_config: { reasoning_effort_map: { off: null } },
      results: [],
    } as unknown as ProbeReport

    const suggestions = buildProbeSuggestions(
      detected,
      {
        dialect: "openrouter",
        maxTokensField: "max_completion_tokens",
        sendToolChoice: true,
        supportsText: true,
        supportsVision: false,
        supportsStreamUsage: true,
        reasoningEffortMap: {},
      },
      { openrouter: { off: null, low: "low", medium: "medium", high: "high" } },
    )

    expect(suggestions).toHaveLength(1)
    expect(suggestions[0]).toMatchObject({
      id: "reasoning_effort_map",
      after: { off: null, low: "low", medium: "medium", high: "high" },
    })
  })

  it("prefers the individually probed level map over dialect defaults", () => {
    const detected = {
      model: "model-a",
      suggested_dialect: "openrouter",
      suggested_config: {
        reasoning_effort_map: {
          off: "none",
          minimal: null,
          low: "low",
          medium: null,
          high: "high",
          xhigh: null,
          max: null,
        },
      },
      results: [],
    } as unknown as ProbeReport

    const suggestions = buildProbeSuggestions(
      detected,
      {
        dialect: "openrouter",
        maxTokensField: "max_completion_tokens",
        sendToolChoice: true,
        supportsText: true,
        supportsVision: false,
        supportsStreamUsage: true,
        reasoningEffortMap: {},
      },
      {
        openrouter: {
          off: null,
          minimal: "minimal",
          low: "low",
          medium: "medium",
          high: "high",
          xhigh: "xhigh",
          max: "max",
        },
      },
    )

    expect(suggestions[0]?.after).toEqual({
      off: "none",
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: null,
      max: null,
    })
  })
})
