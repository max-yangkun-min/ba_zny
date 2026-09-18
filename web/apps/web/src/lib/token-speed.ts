/** Approximate input size only; generation speed uses provider usage and timing. */
export function estimateTokenCount(text: string): number {
  const cjkCount = (text.match(/[\u3400-\u9FFF]/g) ?? []).length
  const otherCount = Math.max(0, text.replace(/\s/g, "").length - cjkCount)
  return Math.max(0, Math.round(cjkCount * 1.2 + otherCount / 4))
}
