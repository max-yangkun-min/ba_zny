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
  setClient: () => {},
}

type UiBridgeState = ComposerChannelsState & typeof actions

function getState(): UiBridgeState {
  return { ...composerChannels.getState(), ...actions }
}

function useUiBridgeStoreHook<T>(selector: (state: UiBridgeState) => T): T {
  return selector(getState())
}

export const useUiBridgeStore = Object.assign(useUiBridgeStoreHook, {
  getState,
  subscribe: composerChannels.subscribe,
})
