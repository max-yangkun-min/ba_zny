/**
 * 输入框通道（待发上下文、追加文字、代发请求、模型草稿）。实现只有一份，在 agent-react 的
 * `composerChannels`（聊天输入框从那里取）；这里保留内置 Web 原来的 store 用法（getState() 调方法、
 * 选择器取方法），不再自己存状态。
 */
import {
  type ComposerChannelsState,
  composerChannels,
  type DraftAppendSignal,
  type PendingContextSignal,
  type SendRequestSignal,
} from "@blade-hq/agent-react/internal"

export type { DraftAppendSignal, PendingContextSignal, SendRequestSignal }

const actions = {
  addPendingContext: composerChannels.addPendingContext,
  removePendingContext: composerChannels.removePendingContext,
  consumePendingContexts: composerChannels.consumePendingContexts,
  clearPendingContexts: composerChannels.clearPendingContexts,
  addDraftAppend: composerChannels.addDraftAppend,
  consumeDraftAppends: composerChannels.consumeDraftAppends,
  clearDraftAppends: composerChannels.clearDraftAppends,
  addSendRequest: composerChannels.addSendRequest,
  consumeSendRequests: composerChannels.consumeSendRequests,
  clearSendRequests: composerChannels.clearSendRequests,
  setModelDraft: composerChannels.setModelDraft,
  clearModelDraft: composerChannels.clearModelDraft,
  clearSession: composerChannels.clearSession,
  // bootstrap 给每个 store 接 client；通道不需要
  setClient: () => {},
}

type UiBridgeState = ComposerChannelsState & typeof actions

function getState(): UiBridgeState {
  return { ...composerChannels.getState(), ...actions }
}

/** 只支持取方法的选择器（状态本身由输入框在 agent-react 里读）。 */
function useUiBridgeStoreHook<T>(selector: (state: UiBridgeState) => T): T {
  return selector(getState())
}

export const useUiBridgeStore = Object.assign(useUiBridgeStoreHook, {
  getState,
  subscribe: composerChannels.subscribe,
})
