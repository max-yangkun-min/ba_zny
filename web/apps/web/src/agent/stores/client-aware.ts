import type { StoreApi } from "zustand"
import type { BladeClient } from "@blade-hq/agent-client"

export interface ClientAwareState {
  _client: BladeClient | null
  setClient: (client: BladeClient) => void
}

export function createClientActions<T extends ClientAwareState>(
  set: StoreApi<T>["setState"],
): ClientAwareState {
  return {
    _client: null,
    setClient: (client) => set({ _client: client } as Partial<T>),
  }
}
