import { useMemo } from "react"
import { useModelCatalog, useModelPreferences } from "../services"

/**
 * 模型目录还在加载时按回车的提示。这时发出去拿不到用户选的模型与推理强度，所以不发送；
 * 但发送按钮只对点击生效，回车绕过了它，不提示就是静默吞掉（#3103）。
 */
export const MODEL_LOADING_SEND_HINT = "正在加载模型配置，请稍后再发送"

export type ModelLoadingSendGate = { blocked: false } | { blocked: true; hint: string | null }

/**
 * 模型目录加载中的发送判定，首页输入框（apps/web HomeInput）与会话输入框（ChatInput）共用：
 * 加载中一律不发；输入框里有可发送的内容时给出提示，空输入框按回车不打扰。
 * 「有没有可发送的内容」由各输入框按自己的内容模型算好传进来。
 */
export function gateSendWhileModelLoading(isModelLoading: boolean, hasContent: boolean): ModelLoadingSendGate {
  if (!isModelLoading) return { blocked: false }
  return { blocked: true, hint: hasContent ? MODEL_LOADING_SEND_HINT : null }
}

interface ResolvedModelState {
  resolvedModel: string
  hasAvailableModel: boolean
  isLoading: boolean
}

export interface ExplicitModelSelection {
  sessionId: string | null
  model: string
}

/**
 * A selector choice is a composer draft until chat:send accepts it and the
 * server broadcasts session:updated. Keep it separate from the persisted
 * session model so a session-list refresh cannot discard the next-send choice.
 */
export function resolveComposerModel(
  activeSessionId: string | null,
  persistedModel: string | null | undefined,
  explicitSelection: ExplicitModelSelection | null,
): string | null {
  if (explicitSelection?.sessionId === activeSessionId) {
    return explicitSelection.model
  }
  return persistedModel || null
}

export function resolveModelChoice({
  activeSessionModel,
  preferredModel,
  defaultModel,
  models,
  isLoading,
  unavailableProviderIds = [],
  unavailableModelIds = [],
}: {
  activeSessionModel?: string | null
  preferredModel?: string | null
  defaultModel: string
  models: readonly { id: string }[]
  isLoading: boolean
  unavailableProviderIds?: readonly string[]
  unavailableModelIds?: readonly string[]
}): ResolvedModelState {
  if (isLoading) {
    const optimistic = activeSessionModel || preferredModel || defaultModel || ""
    return {
      resolvedModel: optimistic,
      hasAvailableModel: !!optimistic,
      isLoading,
    }
  }

  const ids = models.map((model) => model.id)
  const inList = (id: string | null | undefined): id is string =>
    !!id && ids.includes(id)

  if (activeSessionModel) {
    const provider = activeSessionModel.includes("::") ? activeSessionModel.split("::", 1)[0] : "default"
    if (
      models.length === 0 &&
      (unavailableProviderIds.length > 0 || unavailableModelIds.length > 0)
    ) {
      return { resolvedModel: activeSessionModel, hasAvailableModel: true, isLoading }
    }
    if (inList(activeSessionModel)) {
      return {
        resolvedModel: activeSessionModel,
        hasAvailableModel: true,
        isLoading,
      }
    }
    if (unavailableProviderIds.includes(provider) && !unavailableModelIds.includes(activeSessionModel)) {
      return { resolvedModel: activeSessionModel, hasAvailableModel: true, isLoading }
    }
    if (inList(defaultModel)) {
      return { resolvedModel: defaultModel, hasAvailableModel: true, isLoading }
    }
    return {
      resolvedModel: "",
      hasAvailableModel: false,
      isLoading,
    }
  }
  if (inList(preferredModel)) {
    return { resolvedModel: preferredModel, hasAvailableModel: true, isLoading }
  }
  if (inList(defaultModel)) {
    return { resolvedModel: defaultModel, hasAvailableModel: true, isLoading }
  }
  if (ids.length > 0) {
    return { resolvedModel: ids[0], hasAvailableModel: true, isLoading }
  }

  return { resolvedModel: "", hasAvailableModel: false, isLoading }
}

export function useResolvedModel(activeSessionModel?: string | null): {
  resolvedModel: string
  hasAvailableModel: boolean
  thinkingAvailable: boolean
  reasoningLevels: string[]
  defaultReasoningLevel: string
  modelAvailabilityMessage: string
  supportsImage: boolean | undefined
  isLoading: boolean
} {
  const { models, defaultModel, thinkingAvailable, isLoading, unavailableProviderIds, unavailableModelIds } = useModelCatalog()
  const { preferredModel } = useModelPreferences()

  const resolved = useMemo(() => {
    return resolveModelChoice({
      activeSessionModel,
      preferredModel,
      defaultModel,
      models,
      isLoading,
      unavailableProviderIds,
      unavailableModelIds,
    })
  }, [activeSessionModel, preferredModel, defaultModel, models, isLoading, unavailableProviderIds, unavailableModelIds])

  const selectedThinkingAvailable =
    models.find((model) => model.id === resolved.resolvedModel)?.thinkingAvailable ??
    thinkingAvailable
  const selectedModel = models.find((model) => model.id === resolved.resolvedModel)
  const modelAvailabilityMessage = resolved.hasAvailableModel
    ? ""
    : activeSessionModel && models.length > 0
      ? "当前会话模型不可用，请重新选择模型"
      : "没有可用于文本对话的模型，请检查模型服务配置"
  return {
    ...resolved,
    thinkingAvailable: selectedThinkingAvailable,
    reasoningLevels: selectedModel?.reasoningLevels ?? [],
    defaultReasoningLevel: selectedModel?.defaultReasoningLevel ?? "",
    modelAvailabilityMessage,
    // Undefined means the catalog is still loading or the model does not
    // publish this optional capability. In either case keep existing upload
    // behavior until the server has explicitly said images are unsupported.
    supportsImage:
      selectedModel?.supportsImage ?? selectedModel?.inputModalities?.includes("image"),
  }
}

/** 某个模型上次选的推理强度（没有选过时为 null）。 */
export function useReasoningLevelPreference(modelId: string): {
  reasoningLevelPreference: string | null
  setReasoningLevelPreference: (level: string) => void
} {
  const { reasoningLevels, setReasoningLevel } = useModelPreferences()
  return {
    reasoningLevelPreference: modelId ? (reasoningLevels[modelId] ?? null) : null,
    setReasoningLevelPreference: (level) => {
      if (modelId) setReasoningLevel(modelId, level)
    },
  }
}
