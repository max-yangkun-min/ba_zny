import type { ChatMessage } from "@blade-hq/agent-client/internal"

export function findLatestReasoningMessageIndex(messages: readonly ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].reasoning) return index
  }
  return -1
}
