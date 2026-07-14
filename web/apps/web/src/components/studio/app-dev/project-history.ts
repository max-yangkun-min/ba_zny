interface HistoryTurn {
  blocks?: Array<{ type: string; content: unknown }>
}

export function turnTextSummary(turn: HistoryTurn) {
  const text = (turn.blocks ?? [])
    .filter((block) => block.type === "text")
    .map((block) =>
      typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? ""),
    )
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
  return text.length > 64 ? `${text.slice(0, 64)}...` : text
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
