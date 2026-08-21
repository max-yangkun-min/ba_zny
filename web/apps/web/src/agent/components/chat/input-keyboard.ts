export interface ChatInputKeyboardEvent {
  key: string
  shiftKey: boolean
  isComposing: boolean
  keyCode?: number
}

/**
 * Browsers differ: some IME implementations expose only keyCode 229.
 * Keep these predicates in sync with packages/agent-react/src/components/ChatInput.tsx.
 */
export function isImeCompositionKey(event: ChatInputKeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229
}

export function shouldSubmitChatInput(
  event: ChatInputKeyboardEvent,
  menuOpen: boolean,
): boolean {
  return event.key === "Enter" && !event.shiftKey && !menuOpen && !isImeCompositionKey(event)
}

export function shouldHandleHistoryKey(
  event: ChatInputKeyboardEvent,
  menuOpen: boolean,
): boolean {
  return (
    !menuOpen &&
    !isImeCompositionKey(event) &&
    (event.key === "ArrowUp" || event.key === "ArrowDown")
  )
}
