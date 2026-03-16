import type { ChatMessage } from "../../schemas/message"

export function extractLatestPlanMessages(messages: ChatMessage[]): ChatMessage[] {
  let enterIndex = -1
  let exitIndex = -1

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message.kind === "planning_exit" && exitIndex === -1) {
      exitIndex = i
      continue
    }
    if (message.kind === "planning_enter") {
      enterIndex = i
      break
    }
  }

  if (enterIndex === -1) {
    return []
  }

  const sliceEnd = exitIndex > enterIndex ? exitIndex : messages.length
  return messages.slice(enterIndex + 1, sliceEnd).filter((message) => {
    return message.kind !== "planning_enter" && message.kind !== "planning_exit"
  })
}
