import { create } from "zustand"
import type { AskUserAnswerData } from "../components/chat/AskUserQuestionBlock"
import { createClientActions, type ClientAwareState } from "./client-aware"

export type AnswerCallback = (
  answer: string,
  toolCallId: string,
  answerData: AskUserAnswerData,
) => void

interface AnswerCallbackState extends ClientAwareState {
  callbacks: Record<string, AnswerCallback | undefined>
  setAnswerCallback: (sessionId: string, callback?: AnswerCallback) => void
}

export const useAnswerCallbackStore = create<AnswerCallbackState>()((set) => ({
  ...createClientActions(set),
  callbacks: {},
  setAnswerCallback: (sessionId, callback) => {
    set((state) => ({
      callbacks: {
        ...state.callbacks,
        [sessionId]: callback,
      },
    }))
  },
}))
