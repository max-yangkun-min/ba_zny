/**
 * 把 whatif-rerun 后端组装的 prompt 文本解析成可折叠展示的结构。
 *
 * 当前后端格式（`host/orchestrator/whatif_rerun.py::_compose_whatif_prompt`）：
 *
 *   以下消息和 step 产物标记为 deprecated_by_rerun，请基于最新用户假设从 step{N} 开始完整重新推演，不要复用旧结论。
 *
 *   [引用]
 *   [步骤{n} · {label}]
 *   {snapshot markdown…（内部允许空行）}
 *   [步骤{m} · {label}]
 *   {snapshot markdown…}
 *
 *   [用户输入]
 *   {用户真正输入的文本}
 *
 * Legacy 格式（历史 session 里没有 `[用户输入]` 标签）：
 *   …最后一条 snapshot 末尾…
 *   <空行>
 *   {用户真正输入的文本}
 *
 * Legacy 情况下用"从末尾反向扫描第一段连续空行"做切分。markdown 末尾段落
 * 被误吃的风险可接受——总比让用户完全看不到自己的输入好。
 */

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

export interface BuildWhatIfPromptInput {
  fromStep: number
  quotes: Array<{
    stepNumber?: number | null
    label?: string | null
    snapshot?: string | null
  }>
  userText: string
}

const HEADER_RE =
  /^以下消息和 step 产物标记为 deprecated_by_rerun，请基于最新用户假设从 step(\d+) 开始完整重新推演，不要复用旧结论。$/

const QUOTE_HEADER_RE = /^\[步骤(\d+)\s*·\s*(.+?)\]$/
const USER_INPUT_TAG = "[用户输入]"

export function buildWhatIfPrompt({
  fromStep,
  quotes,
  userText,
}: BuildWhatIfPromptInput): string {
  const lines: string[] = [
    `以下消息和 step 产物标记为 deprecated_by_rerun，请基于最新用户假设从 step${fromStep} 开始完整重新推演，不要复用旧结论。`,
  ]
  if (quotes.length > 0) {
    lines.push("")
    lines.push("[引用]")
    for (const quote of quotes) {
      const stepNumber = Number.isFinite(quote.stepNumber) ? quote.stepNumber : null
      const label = quote.label?.trim() || "卡片"
      lines.push(`[步骤${stepNumber ?? "?"} · ${label}]`)
      lines.push(quote.snapshot ?? "")
    }
  }
  if (userText) {
    lines.push("")
    lines.push(USER_INPUT_TAG)
    lines.push(userText)
  }
  return lines.join("\n")
}

export function parseWhatIfPrompt(text: string): ParsedWhatIfPrompt | null {
  const trimmed = text.replace(/\r\n/g, "\n").trimEnd()
  const lines = trimmed.split("\n")
  if (lines.length === 0) return null

  const headerMatch = lines[0].match(HEADER_RE)
  if (!headerMatch) return null

  const fromStep = Number.parseInt(headerMatch[1], 10)

  const userTagIdx = lines.indexOf(USER_INPUT_TAG)
  const hasUserTag = userTagIdx >= 0
  const quoteBlockEndExclusive = hasUserTag ? userTagIdx : lines.length

  // 收集 [引用] 段内的所有 quote header 行号
  const quoteHeaderIdxs: number[] = []
  let refBlockFound = false
  for (let i = 1; i < quoteBlockEndExclusive; i++) {
    if (!refBlockFound && lines[i].trim() === "[引用]") {
      refBlockFound = true
      continue
    }
    if (refBlockFound && lines[i].match(QUOTE_HEADER_RE)) {
      quoteHeaderIdxs.push(i)
    }
  }

  // Legacy 模式下从最后一条 snapshot 的末尾反向找"第一段连续空行"作为
  // snapshot / userText 分隔点。有 [用户输入] 标签时不走这条。
  let legacyUserTextStart = -1
  if (!hasUserTag && quoteHeaderIdxs.length > 0) {
    const lastSnapshotStart = quoteHeaderIdxs[quoteHeaderIdxs.length - 1] + 1
    // 从末尾（lines.length - 1）往前扫，找第一段连续空行
    let i = lines.length - 1
    // 跳过末尾可能的空行
    while (i >= lastSnapshotStart && lines[i].trim() === "") i -= 1
    // 回扫直到遇到空行
    while (i >= lastSnapshotStart && lines[i].trim() !== "") i -= 1
    // i 此时要么 < lastSnapshotStart（没找到空行，说明整个尾部都是一段文本，
    // 保留作为 snapshot 一部分），要么指向空行
    if (i >= lastSnapshotStart) {
      legacyUserTextStart = i + 1
    }
  }

  const quotes: WhatIfQuote[] = quoteHeaderIdxs.map((headerIdx, k) => {
    const m = lines[headerIdx].match(QUOTE_HEADER_RE)!
    const isLast = k + 1 >= quoteHeaderIdxs.length
    let endIdxExclusive: number
    if (!isLast) {
      endIdxExclusive = quoteHeaderIdxs[k + 1]
    } else if (legacyUserTextStart >= 0) {
      endIdxExclusive = legacyUserTextStart
    } else {
      endIdxExclusive = quoteBlockEndExclusive
    }
    const snapshotLines = lines.slice(headerIdx + 1, endIdxExclusive)
    while (snapshotLines.length && snapshotLines[snapshotLines.length - 1].trim() === "") {
      snapshotLines.pop()
    }
    return {
      stepNumber: Number.parseInt(m[1], 10),
      label: m[2].trim(),
      snapshot: snapshotLines.join("\n"),
    }
  })

  let userText = ""
  if (hasUserTag) {
    const rest = lines.slice(userTagIdx + 1)
    while (rest.length > 0 && rest[0].trim() === "") rest.shift()
    while (rest.length > 0 && rest[rest.length - 1].trim() === "") rest.pop()
    userText = rest.join("\n")
  } else if (legacyUserTextStart >= 0) {
    const rest = lines.slice(legacyUserTextStart)
    while (rest.length > 0 && rest[0].trim() === "") rest.shift()
    while (rest.length > 0 && rest[rest.length - 1].trim() === "") rest.pop()
    userText = rest.join("\n")
  }

  return {
    fromStep: Number.isFinite(fromStep) ? fromStep : null,
    quotes,
    userText,
  }
}
