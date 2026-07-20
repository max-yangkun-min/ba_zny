import { isHiddenInternalMessage } from "@blade-hq/agent-kit/react"

interface HistoryTurn {
  blocks?: Array<{ type: string; content: unknown }>
}

function turnText(turn: HistoryTurn) {
  return (turn.blocks ?? [])
    .filter((block) => block.type === "text")
    .map((block) =>
      typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? ""),
    )
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
}

export function turnTextSummary(turn: HistoryTurn) {
  const text = turnText(turn)
  return text.length > 64 ? `${text.slice(0, 64)}...` : text
}

export function isHiddenProjectHistoryTurn(turn: HistoryTurn) {
  return isHiddenInternalMessage({
    role: "user",
    content: turnText(turn),
  })
}

export function isSystemGeneratedPrompt(text: string) {
  const normalized = text.trim()
  return (
    normalized.startsWith("本项目刚刚创建。当前会话已使用 app-dev/default 角色启动") ||
    normalized.startsWith("本项目刚刚创建，已进入应用开发工作台") ||
    normalized.startsWith("<system-notification>") ||
    normalized.startsWith("[system-notification]")
  )
}
