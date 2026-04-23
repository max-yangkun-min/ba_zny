import { create } from "zustand"
import type { AskUserAnswerData } from "../components/chat/AskUserQuestionBlock"

export type AnswerCallback = (
  answer: string,
  toolCallId: string,
  answerData: AskUserAnswerData,
) => void

interface AnswerCallbackState {
  callbacks: Record<string, AnswerCallback | undefined>
  setAnswerCallback: (sessionId: string, callback?: AnswerCallback) => void
}

export const useAnswerCallbackStore = create<AnswerCallbackState>()((set) => ({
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
