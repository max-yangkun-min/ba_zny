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

  return messages
    .slice(enterIndex + 1)
    .filter((message, offset) => {
      const absoluteIndex = enterIndex + 1 + offset
      if (message.kind === "planning_enter" || message.kind === "planning_exit") {
        return false
      }
      if (exitIndex !== -1 && absoluteIndex > exitIndex) {
        return message.kind === "plan_status"
      }
      return true
    })
}
