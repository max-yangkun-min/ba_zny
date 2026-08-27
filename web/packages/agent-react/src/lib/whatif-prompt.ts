/** 一条 canonical what-if 消息中的引用快照。 */
export interface WhatIfQuote {
  stepNumber: number | null
  label: string
  snapshot: string
}

export interface ParsedWhatIfPrompt {
  fromStep: number | null
  quotes: WhatIfQuote[]
  userText: string
}

const HEADER_RE =
  /^以下消息和 step 产物标记为 deprecated_by_rerun，请基于最新用户假设从 step(\d+) 开始完整重新推演，不要复用旧结论。$/
const QUOTE_HEADER_RE = /^\[步骤(\d+)\s*·\s*(.+?)\]$/
const USER_INPUT_TAG = "[用户输入]"

/**
 * 解析 Server 历史与流式消息共用的 canonical what-if 文本。
 *
 * 无 `[用户输入]` 标签的历史消息仍按最后一条快照尾部的空行切分，保持内置
 * Web 原有兼容行为。
 */
export function parseWhatIfPrompt(text: string): ParsedWhatIfPrompt | null {
  const lines = text.replace(/\r\n/g, "\n").trimEnd().split("\n")
  const headerMatch = lines[0]?.match(HEADER_RE)
  if (!headerMatch) return null

  const userTagIdx = lines.indexOf(USER_INPUT_TAG)
  const hasUserTag = userTagIdx >= 0
  const quoteBlockEndExclusive = hasUserTag ? userTagIdx : lines.length
  const quoteHeaderIdxs: number[] = []
  let quoteBlockFound = false
  for (let i = 1; i < quoteBlockEndExclusive; i++) {
    if (!quoteBlockFound && lines[i].trim() === "[引用]") {
      quoteBlockFound = true
    } else if (quoteBlockFound && QUOTE_HEADER_RE.test(lines[i])) {
      quoteHeaderIdxs.push(i)
    }
  }

  let legacyUserTextStart = -1
  if (!hasUserTag && quoteHeaderIdxs.length > 0) {
    const lastSnapshotStart = quoteHeaderIdxs.at(-1)! + 1
    let i = lines.length - 1
    while (i >= lastSnapshotStart && lines[i].trim() === "") i -= 1
    while (i >= lastSnapshotStart && lines[i].trim() !== "") i -= 1
    if (i >= lastSnapshotStart) legacyUserTextStart = i + 1
  }

  const quotes = quoteHeaderIdxs.map((headerIdx, index) => {
    const match = lines[headerIdx].match(QUOTE_HEADER_RE)!
    const nextHeader = quoteHeaderIdxs[index + 1]
    const end = nextHeader ?? (legacyUserTextStart >= 0 ? legacyUserTextStart : quoteBlockEndExclusive)
    const snapshotLines = lines.slice(headerIdx + 1, end)
    while (snapshotLines.at(-1)?.trim() === "") snapshotLines.pop()
    return {
      stepNumber: Number.parseInt(match[1], 10),
      label: match[2].trim(),
      snapshot: snapshotLines.join("\n"),
    }
  })

  const userTextStart = hasUserTag ? userTagIdx + 1 : legacyUserTextStart
  const userLines = userTextStart >= 0 ? lines.slice(userTextStart) : []
  while (userLines[0]?.trim() === "") userLines.shift()
  while (userLines.at(-1)?.trim() === "") userLines.pop()

  const fromStep = Number.parseInt(headerMatch[1], 10)
  return {
    fromStep: Number.isFinite(fromStep) ? fromStep : null,
    quotes,
    userText: userLines.join("\n"),
  }
}
