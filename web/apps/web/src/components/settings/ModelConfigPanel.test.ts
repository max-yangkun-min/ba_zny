import type { RuntimeModelConfigCollection } from "@/agent"
import { describe, expect, it } from "vitest"
import {
  clampModelPanelWidth,
  getModelAvailabilityPresentation,
  isModelEnabledForDisplay,
  modelFormFromConfig,
  resolveReasoningEffortMap,
  resolveThinkingOffPresentation,
  runtimeProvidersFromCollection,
  serializeReasoningEffortMap,
  toggleProviderExpanded,
  withOptimisticDefaultModel,
} from "./model-config-logic"

describe("clampModelPanelWidth", () => {
  it("keeps both resizable panels within usable desktop limits", () => {
    expect(clampModelPanelWidth("catalog", 120)).toBe(240)
    expect(clampModelPanelWidth("catalog", 900)).toBe(460)
    expect(clampModelPanelWidth("inspector", 120)).toBe(280)
    expect(clampModelPanelWidth("inspector", 900)).toBe(560)
  })
})

const collection = {
  items: [
    {
      id: "z-ai/glm-5.2",
      source: "admin",
      overridden: true,
      model: {
        id: "z-ai/glm-5.2",
        label: "GLM 5.2",
        context_window: 1_048_576,
        supports_vision: false,
        dialect: "openrouter",
        effective_dialect: "openrouter",
        dialect_matched_by: "explicit",
        dialect_evidence: "administrator",
        supported_reasoning_levels: ["low", "medium", "high"],
        reasoning_level: "",
        max_tokens: null,
        max_tokens_field: "max_completion_tokens",
        effective_max_tokens_field: "max_completion_tokens",
        temperature: null,
        top_p: null,
        send_tool_choice: true,
        extra_body: null,
        probed_at: "2026-07-27T09:34:11Z",
        probe_summary: "宽松服务；思考格式 openrouter_reasoning",
      },
    },
  ],
} as RuntimeModelConfigCollection

describe("runtimeProvidersFromCollection", () => {
  it("does not invent a default provider for a user with none", () => {
    const empty = {
      ...collection,
      providers: [],
      service: { name: "" },
    } as unknown as RuntimeModelConfigCollection

    // The user list can be genuinely empty, and a fabricated "default" entry
    // would offer a delete that targets an id that does not exist.
    expect(runtimeProvidersFromCollection(empty, { synthesizeDefault: false })).toEqual([])
  })

  it("keeps the page usable while connected to an older single-provider response", () => {
    const legacy = {
      ...collection,
      providers: undefined,
      service: { name: "旧模型服务" },
    } as unknown as RuntimeModelConfigCollection

    expect(runtimeProvidersFromCollection(legacy)).toEqual([
      expect.objectContaining({
        id: "default",
        name: "旧模型服务",
        model_count: 1,
      }),
    ])
  })
})

describe("toggleProviderExpanded", () => {
  it("only changes the selected provider", () => {
    const expanded = { providerA: true, providerB: false }

    expect(toggleProviderExpanded(expanded, "providerA")).toEqual({
      providerA: false,
      providerB: false,
    })
    expect(expanded).toEqual({ providerA: true, providerB: false })
  })

  it("collapses an untracked provider from its default expanded state", () => {
    expect(toggleProviderExpanded({}, "providerA")).toEqual({ providerA: false })
  })
})

describe("serializeReasoningEffortMap", () => {
  it("only saves explicitly edited levels", () => {
    expect(serializeReasoningEffortMap({ high: "high", max: "" })).toEqual({
      high: "high",
      max: null,
    })
  })

  it("keeps an untouched map empty so the dialect defaults remain active", () => {
    expect(serializeReasoningEffortMap({})).toEqual({})
  })

  it("treats a typed null as an unsupported level instead of a provider value", () => {
    expect(serializeReasoningEffortMap({ high: "null", max: "MAX" })).toEqual({
      high: null,
      max: "MAX",
    })
  })
})

describe("resolveReasoningEffortMap", () => {
  it("keeps a non-empty inherited map until the administrator edits it", () => {
    expect(
      resolveReasoningEffortMap({}, { high: "high" }, { high: "high", xhigh: "xhigh" }),
    ).toEqual({ high: "high" })
  })

  it("falls back to the selected dialect when the inherited map is empty", () => {
    expect(resolveReasoningEffortMap({}, {}, { high: "high", xhigh: null })).toEqual({
      high: "high",
      xhigh: null,
    })
  })

  it("uses the explicit map as a complete override", () => {
    expect(resolveReasoningEffortMap({ high: "HIGH", xhigh: "" }, { low: "low" }, {})).toEqual({
      high: "HIGH",
      xhigh: null,
    })
  })
})

describe("resolveThinkingOffPresentation", () => {
  it("offers off for dialects that send an explicit disable switch", () => {
    const off = resolveThinkingOffPresentation("disable")

    expect(off.selectable).toBe(true)
    expect(off.notice).toContain("明确的关闭指令")
  })

  it("offers off for effort-only dialects but warns thinking may still appear", () => {
    const off = resolveThinkingOffPresentation("effort_none")

    expect(off.selectable).toBe(true)
    expect(off.notice).toContain("仍可能输出思考内容")
    expect(off.requestSummary).toBe("effort: none")
  })

  it("hides off when the dialect has no switch to send", () => {
    const off = resolveThinkingOffPresentation("omit")

    expect(off.selectable).toBe(false)
    expect(off.notice).toContain("无法保证生效")
  })

  it("hides off when the service forces thinking on", () => {
    const off = resolveThinkingOffPresentation("unsupported")

    expect(off.selectable).toBe(false)
    expect(off.notice).toContain("强制开启思考")
  })

  it("treats a missing off mode as omit rather than offering an unsafe off", () => {
    expect(resolveThinkingOffPresentation(undefined).selectable).toBe(false)
  })
})

describe("modelFormFromConfig", () => {
  it("keeps inherited reasoning levels out of the editable override", () => {
    const config = {
      ...collection.items[0],
      model: {
        ...collection.items[0].model,
        reasoning_effort_map: {},
        effective_reasoning_effort_map: { high: "high", xhigh: null },
      },
    }

    expect(modelFormFromConfig(config).reasoningEffortMap).toEqual({})
  })
})

describe("withOptimisticDefaultModel", () => {
  it("updates the visible and administrator default immediately", () => {
    const updated = withOptimisticDefaultModel(collection, "z-ai/glm-5.2")

    expect(updated.default_model_id).toBe("z-ai/glm-5.2")
    expect(updated.admin_default_model_id).toBe("z-ai/glm-5.2")
    expect(updated.admin_default_available).toBe(true)
    expect(updated.default_source).toBe("admin")
    expect(updated).not.toBe(collection)
  })
})

describe("getModelAvailabilityPresentation", () => {
  it("does not treat a completed but inconclusive probe as success", () => {
    expect(
      getModelAvailabilityPresentation({
        chat_availability: "unknown",
        disabled_reason: "",
        enabled: false,
        probed_at: "2026-07-30T10:00:00Z",
      }),
    ).toEqual({
      label: "检测结果未确认，仍可使用",
      listLabel: "检测结果未确认，仍可使用",
      probePassed: false,
      canEnable: true,
    })
  })

  it("shows a clear waiting state before the first probe", () => {
    expect(
      getModelAvailabilityPresentation({
        chat_availability: "unknown",
        disabled_reason: "",
        enabled: false,
        probed_at: null,
      }).label,
    ).toBe("尚未检测，仍可使用")
  })

  it("only marks an available probed model as passed", () => {
    expect(
      getModelAvailabilityPresentation({
        chat_availability: "available",
        disabled_reason: "",
        enabled: false,
        probed_at: "2026-07-30T10:00:00Z",
      }),
    ).toEqual({
      label: "检测通过，可启用",
      listLabel: "检测通过，可启用",
      probePassed: true,
      canEnable: true,
    })
  })

  it("uses the explicit reason for a model that cannot be used in chat", () => {
    expect(
      getModelAvailabilityPresentation({
        chat_availability: "unsupported",
        disabled_reason: "该模型仅支持批处理",
        enabled: false,
        probed_at: "2026-07-30T10:00:00Z",
      }),
    ).toEqual({
      label: "该模型仅支持批处理",
      listLabel: "该模型仅支持批处理",
      probePassed: false,
      canEnable: false,
    })
  })
})

describe("isModelEnabledForDisplay", () => {
  it("forces an unavailable model switch off even when stale data says enabled", () => {
    expect(
      isModelEnabledForDisplay({
        chat_availability: "unhealthy",
        enabled: true,
      }),
    ).toBe(false)
  })

  it("shows the switch on only for an enabled chat model", () => {
    expect(
      isModelEnabledForDisplay({
        chat_availability: "available",
        enabled: true,
      }),
    ).toBe(true)
  })

  it("allows an enabled model before its availability has been probed", () => {
    expect(
      isModelEnabledForDisplay({
        chat_availability: "unknown",
        enabled: true,
      }),
    ).toBe(true)
  })
})
