import { useMemo } from "react"
import { useModelConfig, usePreferredModel } from "./use-model-preferences"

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
  const sessionModel = activeSessionModel
  const inList = (id: string | null | undefined): id is string =>
    !!id && ids.includes(id)

  if (inList(activeSessionModel)) {
    return {
      resolvedModel: activeSessionModel,
      hasAvailableModel: true,
      isLoading,
    }
  }
  const provider = sessionModel?.includes("::") ? sessionModel.split("::", 1)[0] : "default"
  if (sessionModel && unavailableProviderIds.includes(provider) && !unavailableModelIds.includes(sessionModel)) {
    return { resolvedModel: sessionModel, hasAvailableModel: true, isLoading }
  }
  // 会话原模型失效后使用系统默认模型，不让用户处理服务配置变化。
  // 此时不采用个人偏好：系统默认才是管理员为不可用模型设置的回退目标。
  if (activeSessionModel) {
    if (inList(defaultModel)) {
      return { resolvedModel: defaultModel, hasAvailableModel: true, isLoading }
    }
    return { resolvedModel: "", hasAvailableModel: false, isLoading }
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
  const { models, defaultModel, thinkingAvailable, isLoading, unavailableProviderIds, unavailableModelIds } = useModelConfig()
  const { preferredModel } = usePreferredModel()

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
