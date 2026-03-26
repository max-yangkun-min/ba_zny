import { createContext, useContext } from "react"

export interface CardContextValue {
  sendMessage?: (content: string) => Promise<void>
  sessionId?: string
  messageId?: string
}

export const CardContext = createContext<CardContextValue>({})

export const useCardContext = () => useContext(CardContext)
