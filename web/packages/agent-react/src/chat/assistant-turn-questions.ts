import type { ChatMessage, ToolCallInfo } from "@blade-hq/agent-client/internal"
import type { AskUserAnswerData } from "./AskUserQuestionBlock"
import { formatToolName } from "./display-utils"

function getAgentToolCallIds(messages: ChatMessage[]) {
  return new Set(
    messages
      .flatMap((message) => message.tool_calls ?? [])
      .filter((toolCall) => formatToolName(toolCall.name) === "Agent")
      .map((toolCall) => toolCall.id),
  )
}

export function collectTurnMessages({
  rootMessages,
  sessionMessages,
  agentLoops,
}: {
  rootMessages: ChatMessage[]
  sessionMessages: ChatMessage[]
  agentLoops: Record<string, { toolCallId: string }>
}) {
  const collectedLoopNames = new Set<string>()
  const visitedToolCallIds = new Set<string>()
  let pendingToolCallIds = [...getAgentToolCallIds(rootMessages)]

  while (pendingToolCallIds.length > 0) {
    const currentIds = pendingToolCallIds
    pendingToolCallIds = []

    for (const [loopName, info] of Object.entries(agentLoops)) {
      if (collectedLoopNames.has(loopName) || visitedToolCallIds.has(info.toolCallId)) continue
      if (!currentIds.includes(info.toolCallId)) continue

      visitedToolCallIds.add(info.toolCallId)
      collectedLoopNames.add(loopName)
      const childMessages = sessionMessages.filter((message) => message.loop_name === loopName)
      pendingToolCallIds.push(...getAgentToolCallIds(childMessages))
    }
  }

  if (collectedLoopNames.size === 0) return rootMessages

  const rootIds = new Set(rootMessages.map((message) => message.entry_id).filter(Boolean))
  const childMessages = sessionMessages.filter(
    (message) =>
      message.loop_name &&
      collectedLoopNames.has(message.loop_name) &&
      (!message.entry_id || !rootIds.has(message.entry_id)),
  )
  const merged = [...rootMessages, ...childMessages]
  merged.sort((a, b) => {
    const ta = a.timestamp ?? ""
    const tb = b.timestamp ?? ""
    return ta < tb ? -1 : ta > tb ? 1 : 0
  })
  return merged
}

export function getPersistentAskUserQuestions(messages: ChatMessage[]) {
  return messages.flatMap((message) =>
    (message.tool_calls ?? [])
      .filter((toolCall) => formatToolName(toolCall.name) === "AskUserQuestion")
      .map((toolCall) => ({ toolCall, turnBlocks: message.blocks })),
  )
}

export function toolCallAnswered(
  toolCall: ToolCallInfo,
  sessionStatus: string | undefined,
  answerData: AskUserAnswerData | undefined,
) {
  if (formatToolName(toolCall.name) !== "AskUserQuestion") {
    return sessionStatus !== "waiting_for_input"
  }
  if (answerData) return true
  return !(
    toolCall.status === "awaiting_answer" ||
    (toolCall.status === "done" && sessionStatus === "waiting_for_input")
  )
}
