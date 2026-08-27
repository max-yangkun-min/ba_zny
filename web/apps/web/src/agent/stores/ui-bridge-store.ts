import { create } from "zustand"
import { createClientActions, type ClientAwareState } from "./client-aware"

function buildSignalId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  return `bridge-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function clearSignalRecord<T>(
  record: Record<string, T[]>,
  sessionId: string,
) {
  if (!(sessionId in record)) {
    return record
  }

  const next = { ...record }
  delete next[sessionId]
  return next
}

function clearValueRecord<T>(record: Record<string, T>, sessionId: string) {
  if (!(sessionId in record)) return record
  const next = { ...record }
  delete next[sessionId]
  return next
}

export interface PendingContextSignal {
  id: string
  label: string
  content: string
  imageUrl?: string
}

export interface DraftAppendSignal {
  id: string
  text: string
  separate?: boolean
}

export interface SendRequestSignal {
  id: string
}

interface UiBridgeState extends ClientAwareState {
  pendingContexts: Record<string, PendingContextSignal[]>
  draftAppends: Record<string, DraftAppendSignal[]>
  sendRequests: Record<string, SendRequestSignal[]>
  modelDrafts: Record<string, string>

  addPendingContext: (sessionId: string, context: Omit<PendingContextSignal, "id">) => void
  removePendingContext: (sessionId: string, contextId: string) => void
  consumePendingContexts: (sessionId: string) => PendingContextSignal[]
  clearPendingContexts: (sessionId: string) => void

  addDraftAppend: (sessionId: string, text: string, separate?: boolean) => void
  consumeDraftAppends: (sessionId: string) => DraftAppendSignal[]
  clearDraftAppends: (sessionId: string) => void

  addSendRequest: (sessionId: string) => void
  consumeSendRequests: (sessionId: string) => SendRequestSignal[]
  clearSendRequests: (sessionId: string) => void

  setModelDraft: (sessionId: string, model: string) => void
  clearModelDraft: (sessionId: string) => void

  clearSession: (sessionId: string) => void
}

export const useUiBridgeStore = create<UiBridgeState>()((set, get) => ({
  ...createClientActions(set),
  pendingContexts: {},
  draftAppends: {},
  sendRequests: {},
  modelDrafts: {},

  addPendingContext: (sessionId, context) =>
    set((state) => ({
      pendingContexts: {
        ...state.pendingContexts,
        [sessionId]: [
          ...(state.pendingContexts[sessionId] ?? []),
          {
            id: buildSignalId(),
            label: context.label,
            content: context.content,
            imageUrl: context.imageUrl,
          },
        ],
      },
    })),
  removePendingContext: (sessionId, contextId) =>
    set((state) => {
      const contexts = state.pendingContexts[sessionId]
      if (!contexts?.length) {
        return state
      }

      const nextContexts = contexts.filter((context) => context.id !== contextId)
      if (nextContexts.length === contexts.length) {
        return state
      }

      return {
        pendingContexts:
          nextContexts.length > 0
            ? {
                ...state.pendingContexts,
                [sessionId]: nextContexts,
              }
            : clearSignalRecord(state.pendingContexts, sessionId),
      }
    }),
  consumePendingContexts: (sessionId) => {
    const signals = get().pendingContexts[sessionId] ?? []
    if (signals.length === 0) return []
    set((state) => ({
      pendingContexts: clearSignalRecord(state.pendingContexts, sessionId),
    }))
    return signals
  },
  clearPendingContexts: (sessionId) =>
    set((state) => ({
      pendingContexts: clearSignalRecord(state.pendingContexts, sessionId),
    })),

  addDraftAppend: (sessionId, text, separate) =>
    set((state) => ({
      draftAppends: {
        ...state.draftAppends,
        [sessionId]: [
          ...(state.draftAppends[sessionId] ?? []),
          {
            id: buildSignalId(),
            text,
            separate,
          },
        ],
      },
    })),
  consumeDraftAppends: (sessionId) => {
    const signals = get().draftAppends[sessionId] ?? []
    if (signals.length === 0) return []
    set((state) => ({
      draftAppends: clearSignalRecord(state.draftAppends, sessionId),
    }))
    return signals
  },
  clearDraftAppends: (sessionId) =>
    set((state) => ({
      draftAppends: clearSignalRecord(state.draftAppends, sessionId),
    })),

  addSendRequest: (sessionId) =>
    set((state) => ({
      sendRequests: {
        ...state.sendRequests,
        [sessionId]: [
          ...(state.sendRequests[sessionId] ?? []),
          {
            id: buildSignalId(),
          },
        ],
      },
    })),
  consumeSendRequests: (sessionId) => {
    const signals = get().sendRequests[sessionId] ?? []
    if (signals.length === 0) return []
    set((state) => ({
      sendRequests: clearSignalRecord(state.sendRequests, sessionId),
    }))
    return signals
  },
  clearSendRequests: (sessionId) =>
    set((state) => ({
      sendRequests: clearSignalRecord(state.sendRequests, sessionId),
    })),

  setModelDraft: (sessionId, model) =>
    set((state) =>
      state.modelDrafts[sessionId] === model
        ? state
        : { modelDrafts: { ...state.modelDrafts, [sessionId]: model } },
    ),
  clearModelDraft: (sessionId) =>
    set((state) => ({
      modelDrafts: clearValueRecord(state.modelDrafts, sessionId),
    })),

  clearSession: (sessionId) =>
    set((state) => ({
      pendingContexts: clearSignalRecord(state.pendingContexts, sessionId),
      draftAppends: clearSignalRecord(state.draftAppends, sessionId),
      sendRequests: clearSignalRecord(state.sendRequests, sessionId),
    })),
}))
