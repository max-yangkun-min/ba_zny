
export { parseWhatIfPrompt } from "@blade-hq/agent-react/internal"
export type { ParsedWhatIfPrompt, WhatIfQuote } from "@blade-hq/agent-react/internal"

export interface BuildWhatIfPromptInput {
  fromStep: number
  quotes: Array<{
    stepNumber?: number | null
    label?: string | null
    snapshot?: string | null
  }>
  userText: string
}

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
