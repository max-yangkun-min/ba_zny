import { create } from "zustand"
import { createClientActions, type ClientAwareState } from "./client-aware"

export type ConnectionStatus = "connecting" | "connected" | "disconnected"

export interface ConnectionState extends ClientAwareState {
  status: ConnectionStatus
  reconnectAttempt: number
  lastConnectedAt: number | null
  lastDisconnectedAt: number | null
  hasEverConnected: boolean
  markConnecting: (attempt?: number) => void
  markConnected: () => void
  markDisconnected: () => void
  reset: () => void
}

const initialConnectionState = {
  status: "disconnected" as ConnectionStatus,
  reconnectAttempt: 0,
  lastConnectedAt: null,
  lastDisconnectedAt: null,
  hasEverConnected: false,
}

export const useConnectionStore = create<ConnectionState>()((set) => ({
  ...createClientActions(set),
  ...initialConnectionState,

  markConnecting: (attempt = 0) =>
    set({
      status: "connecting",
      reconnectAttempt: attempt,
    }),

  markConnected: () =>
    set({
      status: "connected",
      reconnectAttempt: 0,
      lastConnectedAt: Date.now(),
      hasEverConnected: true,
    }),

  markDisconnected: () =>
    set({
      status: "disconnected",
      reconnectAttempt: 0,
      lastDisconnectedAt: Date.now(),
    }),

  reset: () => set(initialConnectionState),
}))
