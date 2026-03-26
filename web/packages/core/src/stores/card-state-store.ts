import { create } from "zustand"

interface CardStateStore {
  states: Record<string, unknown>
  getCardState: <T>(cardId: string) => T | undefined
  setCardState: <T>(cardId: string, state: T) => void
  removeCardState: (cardId: string) => void
  clearAllStates: () => void
}

export const useCardStateStore = create<CardStateStore>((set, get) => ({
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
