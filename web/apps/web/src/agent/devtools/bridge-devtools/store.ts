import { create } from "zustand"
import type { BridgeEventInput, BridgeEventRecord } from "./types"

const MAX_EVENTS = 500

function buildId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  return `bev-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export interface RegisteredIframe {
  key: string
  label: string
  getContentWindow: () => Window | null
}

interface BridgeDevtoolsState {
  events: BridgeEventRecord[]
  iframes: Record<string, RegisteredIframe>
  record: (event: BridgeEventInput) => void
  clear: () => void
  registerIframe: (entry: RegisteredIframe) => () => void
}

export const useBridgeDevtoolsStore = create<BridgeDevtoolsState>()((set) => ({
  events: [],
  iframes: {},
  record: (input) =>
    set((state) => {
      const record: BridgeEventRecord = {
        id: buildId(),
        ts: Date.now(),
        ...input,
      }
      const events =
        state.events.length >= MAX_EVENTS
          ? [...state.events.slice(state.events.length - MAX_EVENTS + 1), record]
          : [...state.events, record]
      return { events }
    }),
  clear: () => set({ events: [] }),
  registerIframe: (entry) => {
    set((state) => ({ iframes: { ...state.iframes, [entry.key]: entry } }))
    return () => {
      set((state) => {
        if (!(entry.key in state.iframes)) return state
        const next = { ...state.iframes }
        delete next[entry.key]
        return { iframes: next }
      })
    }
  },
}))
