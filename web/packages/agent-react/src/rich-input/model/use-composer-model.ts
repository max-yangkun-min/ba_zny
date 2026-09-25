/**
 * 输入框的模型选择：选择器里的选择先作为「下一条消息的模型草稿」（按会话存在输入框通道里），
 * 发送被服务端接受、`session:updated` 带回同一个模型后，由会话保存的模型接管。还没有会话时
 * （首页、新建、插件侧栏的第一条消息）草稿只在这个输入框里。
 */
import { useEffect, useRef, useState } from "react"
import { composerChannels, useComposerChannels } from "../../chat/runtime/composer-channels"
import { useChatEnvironment, useChatSessionDetail } from "../../chat/runtime/environment"
import { useClientSessionModel } from "../lib/session-data"
import { useModelCatalog, useModelPreferences } from "../services"
import {
  type ExplicitModelSelection,
  resolveComposerModel,
  useReasoningLevelPreference,
  useResolvedModel,
} from "./resolve-model"

export interface ComposerSubmitModels {
  /** 还没有会话、先建会话时用的模型。 */
  newSessionModel: string | null
  /** 随消息发送的模型；null 表示沿用会话已保存的模型。 */
  sendModel: string | null
}

/** 输入框当前的模型选择与推理档位（发送时带上）。 */
export interface ComposerModelState {
  /** 当前选中的模型（加载中时是乐观值）。 */
  selectedModel: string
  hasAvailableModel: boolean
  isLoading: boolean
  /** 没有可用模型时给用户看的说明。 */
  availabilityMessage: string
  thinkingAvailable: boolean
  reasoningLevels: string[]
  selectedReasoningLevel: string
  setReasoningLevel: (level: string) => void
  /** 用户在选择器里选了一个模型。 */
  selectModel: (model: string) => void
  /** 提交那一刻冻结的模型选择（上传与 onBeforeSend 可能要等，发出去的仍是提交时看到的模型）。 */
  freezeForSubmit: () => ComposerSubmitModels
}

function useInjectedSessionModel(sessionId: string | null): string | null {
  return useChatSessionDetail(sessionId)?.model ?? null
}

export function useComposerModel(activeSessionId: string | null): ComposerModelState {
  const [newSessionModelSelection, setNewSessionModelSelection] = useState<ExplicitModelSelection | null>(null)
  const newSessionModelSelectionRef = useRef<ExplicitModelSelection | null>(null)
  const { setPreferredModel } = useModelPreferences()
  const { models: modelCatalog } = useModelCatalog()
  // 会话保存的模型：宿主注入了会话详情就用它（内置 Web 与进入会话时的请求共用缓存），否则自己请求
  const useSessionModel = useChatEnvironment().useSessionDetail ? useInjectedSessionModel : useClientSessionModel
  const activeSessionModel = useSessionModel(activeSessionId)
  const sharedModelDraft = useComposerChannels((state) =>
    activeSessionId ? state.modelDrafts[activeSessionId] : undefined,
  )
  const explicitModelSelection = activeSessionId
    ? sharedModelDraft
      ? { sessionId: activeSessionId, model: sharedModelDraft }
      : null
    : newSessionModelSelection
  const {
    resolvedModel: selectedModel,
    hasAvailableModel,
    thinkingAvailable,
    reasoningLevels,
    defaultReasoningLevel,
    modelAvailabilityMessage,
    isLoading,
  } = useResolvedModel(resolveComposerModel(activeSessionId, activeSessionModel, explicitModelSelection))
  const { reasoningLevelPreference, setReasoningLevelPreference } = useReasoningLevelPreference(selectedModel)

  useEffect(() => {
    if (!activeSessionId || !newSessionModelSelectionRef.current) return
    newSessionModelSelectionRef.current = null
    setNewSessionModelSelection(null)
  }, [activeSessionId])
  useEffect(() => {
    if (!activeSessionId || !sharedModelDraft || isLoading || modelCatalog.length === 0) return
    if (!modelCatalog.some((model) => model.id === sharedModelDraft)) {
      composerChannels.clearModelDraft(activeSessionId)
    }
  }, [activeSessionId, sharedModelDraft, isLoading, modelCatalog])
  useEffect(() => {
    if (!activeSessionId || sharedModelDraft !== activeSessionModel) return
    // session:updated confirmed the choice; the persisted model now owns it.
    composerChannels.clearModelDraft(activeSessionId)
  }, [activeSessionId, activeSessionModel, sharedModelDraft])

  const selectedReasoningLevel =
    (reasoningLevelPreference && reasoningLevels.includes(reasoningLevelPreference) ? reasoningLevelPreference : "") ||
    (reasoningLevels.includes(defaultReasoningLevel) ? defaultReasoningLevel : reasoningLevels[0] || "")

  return {
    selectedModel,
    hasAvailableModel,
    isLoading,
    availabilityMessage: modelAvailabilityMessage,
    thinkingAvailable,
    reasoningLevels,
    selectedReasoningLevel,
    setReasoningLevel: setReasoningLevelPreference,
    selectModel(model) {
      if (activeSessionId) {
        composerChannels.setModelDraft(activeSessionId, model)
      } else {
        const selection = { sessionId: activeSessionId, model }
        newSessionModelSelectionRef.current = selection
        setNewSessionModelSelection(selection)
      }
      setPreferredModel(model)
    },
    freezeForSubmit(): ComposerSubmitModels {
      const latestSharedModelDraft = activeSessionId
        ? composerChannels.getState().modelDrafts[activeSessionId]
        : undefined
      const newSessionModel = resolveComposerModel(
        activeSessionId,
        selectedModel,
        activeSessionId
          ? latestSharedModelDraft
            ? { sessionId: activeSessionId, model: latestSharedModelDraft }
            : null
          : newSessionModelSelectionRef.current,
      )
      // 已有会话且没选过：沿用会话保存的模型；选了但目录里已经没有：用当前解析出的模型
      const sendModel =
        activeSessionId && !latestSharedModelDraft
          ? null
          : activeSessionId && latestSharedModelDraft && !modelCatalog.some((model) => model.id === latestSharedModelDraft)
            ? selectedModel
            : newSessionModel
      return { newSessionModel, sendModel }
    },
  }
}
