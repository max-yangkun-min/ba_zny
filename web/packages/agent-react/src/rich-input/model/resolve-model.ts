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
 * A selector choice is a composer draft until send accepts it and the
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
  fallbackFromUnavailablePreference = false,
}: {
  activeSessionModel?: string | null
  preferredModel?: string | null
  defaultModel: string
  models: readonly { id: string }[]
  isLoading: boolean
  fallbackFromUnavailablePreference?: boolean
  unavailableProviderIds?: readonly string[]
  /**
   * @deprecated 不参与可选性判定，也不该被当成「服务不可用」的依据。
   * 这个列表里同时装管理员主动禁用的模型和探测失败的模型，见
   * `useResolvedModel` 里 `modelAvailabilityMessage` 的注释。保留参数只为不破坏播用方。
   */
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
    return { resolvedModel: activeSessionModel, hasAvailableModel: inList(activeSessionModel), isLoading }
  }

  if (inList(preferredModel)) {
    return { resolvedModel: preferredModel, hasAvailableModel: true, isLoading }
  }
  if (preferredModel && !fallbackFromUnavailablePreference) {
    return { resolvedModel: preferredModel, hasAvailableModel: false, isLoading }
  }
  if (inList(defaultModel)) {
    return { resolvedModel: defaultModel, hasAvailableModel: true, isLoading }
  }
  if (ids.length > 0) {
    return { resolvedModel: ids[0], hasAvailableModel: true, isLoading }
  }

  return { resolvedModel: "", hasAvailableModel: false, isLoading }
}

export function useResolvedModel(activeSessionModel?: string | null, fallbackFromUnavailablePreference = false): {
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
      fallbackFromUnavailablePreference,
      unavailableProviderIds,
      unavailableModelIds,
    })
  }, [activeSessionModel, preferredModel, defaultModel, models, isLoading, fallbackFromUnavailablePreference, unavailableProviderIds, unavailableModelIds])

  const selectedThinkingAvailable =
    models.find((model) => model.id === resolved.resolvedModel)?.thinkingAvailable ??
    thinkingAvailable
  const selectedModel = models.find((model) => model.id === resolved.resolvedModel)
  // `unavailableModelIds` 里同时装着管理员主动禁用的模型和探测失败的模型，
  // 它非空不代表模型服务出了问题：管理员禁用多少模型都不该影响其他模型的正常使用。
  //
  // 只有选中的模型所属 provider 不可用，才是服务级故障——对齐后端
  // `resolve_session_model` 的判定："模型不在目录里且它的 provider 不可用"。
  // 这里不能用 `unavailableProviderIds` 是否非空：多 provider 部署下，无关 provider
  // 挂了不代表当前选中的模型用不了。
  //
  // 模型 id 形如 `provider_id::model_id`，不带前缀的属于 `default` provider
  // （见后端 make_model_config_id / DEFAULT_PROVIDER_ID），不能把模型 id 本身当 provider。
  //
  // 选择为空时无从判断归属的 provider：此时存在任何不可用 provider 就按目录故障处理。
  // 对齐 `ba/internal/host/modelcatalog/selection.go`：空隐式选择回落目录 default，
  // 仍为空且有不可用 provider 时视为目录不可用。
  const modelId = resolved.resolvedModel
  const selectedProviderUnavailable = !modelId
    ? !!unavailableProviderIds?.length
    : !!unavailableProviderIds?.includes(
        modelId.includes("::") ? modelId.split("::", 1)[0] : "default",
      )
  const modelAvailabilityMessage = resolved.hasAvailableModel
    ? ""
    : selectedProviderUnavailable
      ? "模型服务暂时不可用，请稍后重试或重新选择模型"
      : activeSessionModel || preferredModel
      ? "已选模型当前不可用，请重新选择模型"
      : "没有可用于文本对话的模型，请检查模型服务配置"
  return {
    ...resolved,
    thinkingAvailable: selectedThinkingAvailable,
    reasoningLevels: selectedModel?.reasoningLevels ?? [],
    defaultReasoningLevel: selectedModel?.defaultReasoningLevel ?? "",
    modelAvailabilityMessage,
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
