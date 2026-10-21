import { useEffect, useRef, useState } from "react"
import { composerChannels, useComposerChannels } from "../../chat/runtime/composer-channels"
import { useChatEnvironment, useChatSessionDetail } from "../../chat/runtime/environment"
import { useSessionHandle, useSessionSource } from "../../chat/runtime/session-source"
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
  const useSessionModel = useChatEnvironment().useSessionDetail ? useInjectedSessionModel : useClientSessionModel
  const activeSessionModel = useSessionModel(activeSessionId)
  const session = useSessionHandle(activeSessionId)
  const source = useSessionSource()
  const [selectingSession, setSelectingSession] = useState<string | null>(null)
  const selectingRef = useRef<string | null>(null)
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
    composerChannels.clearModelDraft(activeSessionId)
  }, [activeSessionId, activeSessionModel, sharedModelDraft])

  const selectedReasoningLevel =
    (reasoningLevelPreference && reasoningLevels.includes(reasoningLevelPreference) ? reasoningLevelPreference : "") ||
    (reasoningLevels.includes(defaultReasoningLevel) ? defaultReasoningLevel : reasoningLevels[0] || "")

  return {
    selectedModel,
    hasAvailableModel,
    isLoading: isLoading || (!!activeSessionId && (selectingSession === activeSessionId || !session)),
    availabilityMessage: modelAvailabilityMessage,
    thinkingAvailable,
    reasoningLevels,
    selectedReasoningLevel,
    setReasoningLevel: setReasoningLevelPreference,
    selectModel(model) {
      if (activeSessionId) {
        if (selectingRef.current === activeSessionId) return
        selectingRef.current = activeSessionId
        setSelectingSession(activeSessionId)
        composerChannels.setModelDraft(activeSessionId, model)
        const select = (ready: NonNullable<typeof session>) => ready.selectModel(model)
        const pending = source.whenReady
          ? source.whenReady(activeSessionId, select)
          : session ? select(session) : Promise.resolve(false)
        void pending.catch(() => false).then((ok) => {
          if (!ok && composerChannels.getState().modelDrafts[activeSessionId] === model) {
            composerChannels.clearModelDraft(activeSessionId)
          }
        }).finally(() => {
          if (selectingRef.current === activeSessionId) {
            selectingRef.current = null
            setSelectingSession(null)
          }
        })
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
