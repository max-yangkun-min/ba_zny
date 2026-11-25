import { captureClientInputTime, type AgentSession, type InputKind, type MessageContent, type SendOptions, type SessionState } from "@blade-hq/agent-client/internal"

/**
 * 等待回答时直接在输入框里打字：把这段文字当作最近一个子回路 AskUserQuestion 的自由作答，
 * 服务端据此恢复运行，而不是另起一轮。
 */
export function buildPendingAskUserAnswer(
  state: SessionState,
  message: MessageContent,
): Record<string, unknown> | undefined {
  if (state.status !== "waiting_for_input") return undefined
  const text = extractMessageText(message)
  if (!text) return undefined
  for (let turnIndex = state.turns.length - 1; turnIndex >= 0; turnIndex -= 1) {
    const turn = state.turns[turnIndex]
    if (turn.role !== "assistant") continue
    for (let toolIndex = turn.tool_calls.length - 1; toolIndex >= 0; toolIndex -= 1) {
      const toolCall = turn.tool_calls[toolIndex]
      if (toolCall.status !== "awaiting_answer") continue
      if (!toolCall.tool_name.includes("AskUserQuestion")) continue
      return { tool_call_id: toolCall.id, selections: {}, custom: { "0": text } }
    }
  }
  return undefined
}

function extractMessageText(message: MessageContent): string {
  if (typeof message === "string") return message.trim()
  return message
    .filter((part) => part.type === "text")
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join("\n")
    .trim()
}

/** 发送附加项（模型、推理档位、知识库等由富输入给出）。 */
export interface ChatSendExtras {
  signal?: AbortSignal
  model?: string
  modeOverride?: SendOptions["modeOverride"]
  thinkingOverride?: boolean
  reasoningLevel?: string
  contextAttachments?: SendOptions["contextAttachments"]
  refs?: SendOptions["refs"]
  topicAssetRefs?: SendOptions["topicAssetRefs"]
  whatif?: SendOptions["whatif"]
  replayDecision?: SendOptions["replayDecision"]
  /**
   * 默认发送引导消息；显式为 true 时，等待当前运行结束后处理。
   */
  queueWhenRunning?: boolean
  releaseNativeWait?: boolean
  inputKind?: InputKind
  receivedAt?: string
  timeZone?: string
}

/** 向会话发送一条消息。返回服务端是否接受（或已改道进等待队列）。 */
export function sendToSession(
  session: AgentSession,
  message: MessageContent,
  mode?: string,
  askUserAnswer?: Record<string, unknown>,
  extras: ChatSendExtras = {},
): Promise<boolean> {
  extras.signal?.throwIfAborted()
  const captured = captureClientInputTime()
  const answer = askUserAnswer ?? buildPendingAskUserAnswer(session.getState(), message)
  if (extras.modeOverride && answer && !askUserAnswer) return Promise.resolve(false)
  return session.send(message, {
    signal: extras.signal,
    mode,
    modeOverride: extras.modeOverride,
    askUserAnswer: answer,
    model: extras.model,
    thinkingOverride: extras.thinkingOverride,
    reasoningLevel: extras.reasoningLevel,
    refs: extras.refs,
    contextAttachments: extras.contextAttachments,
    topicAssetRefs: extras.topicAssetRefs,
    whatif: extras.whatif,
    replayDecision: extras.replayDecision,
    queueWhenRunning: extras.queueWhenRunning,
    releaseNativeWait: extras.releaseNativeWait ?? (!answer && !extras.queueWhenRunning),
    inputKind: extras.inputKind,
    receivedAt: extras.receivedAt ?? captured.receivedAt,
    timeZone: extras.timeZone ?? captured.timeZone,
  }).then(receipt => receipt.status === "accepted")
}
