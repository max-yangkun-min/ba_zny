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
