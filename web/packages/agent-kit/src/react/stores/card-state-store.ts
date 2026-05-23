import { create } from "zustand"
import { createClientActions, type ClientAwareState } from "./client-aware"

interface CardStateStore extends ClientAwareState {
  states: Record<string, unknown>
  getCardState: <T>(cardId: string) => T | undefined
  setCardState: <T>(cardId: string, state: T) => void
  removeCardState: (cardId: string) => void
  clearAllStates: () => void
}

export const useCardStateStore = create<CardStateStore>((set, get) => ({
  ...createClientActions(set),
  states: {},

  getCardState: <T,>(cardId: string): T | undefined => {
    return get().states[cardId] as T | undefined
  },

  setCardState: <T,>(cardId: string, state: T) => {
    set((prev) => ({
      states: { ...prev.states, [cardId]: state },
    }))
  },

  removeCardState: (cardId: string) => {
    set((prev) => {
      const { [cardId]: _, ...rest } = prev.states
      return { states: rest }
    })
  },

  clearAllStates: () => {
    set({ states: {} })
  },
}))
