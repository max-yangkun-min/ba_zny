const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi
const INCOMPLETE_SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*$/i

/** 找出文本里已经闭合的代码区间（围栏代码块 + 行内代码），跟
 * `heal-incomplete.ts` 里同名逻辑的用途一样——`stripSystemReminders` 在
 * markdown 解析之前对原始文本操作，不感知代码块/行内代码，用户把
 * `<system-reminder>` 当字面例子写在反引号里讨论、或者代码示例里恰好
 * 出现完整的标记形状，都不应该被当成真的内部提醒删掉。 */
/** 已经闭合的代码区间（围栏代码块 + 行内代码）：这些范围里的文字按字面处理，不做替换。 */
export function findCodeRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  let index = 0
  while (index < text.length) {
    const fencedEnd = findFencedCodeEnd(text, index)
    if (fencedEnd !== null) {
      ranges.push([index, fencedEnd])
      index = fencedEnd
      continue
    }
    if (text[index] === "`") {
      const runLength = countRun(text, index, "`")
      const closing = text.indexOf("`".repeat(runLength), index + runLength)
      if (closing !== -1) {
        ranges.push([index, closing + runLength])
        index = closing + runLength
        continue
      }
    }
    index += 1
  }
  return ranges
}

function countRun(text: string, start: number, character: string): number {
  let end = start
  while (text[end] === character) end += 1
  return end - start
}

function findFencedCodeEnd(text: string, start: number): number | null {
  if (start > 0 && text[start - 1] !== "\n") return null
  let markerStart = start
  while (text[markerStart] === " " && markerStart - start < 3) markerStart += 1
  const marker = text[markerStart]
  if (marker !== "`" && marker !== "~") return null
  const runLength = countRun(text, markerStart, marker)
  if (runLength < 3) return null

  let lineStart = text.indexOf("\n", markerStart)
  if (lineStart === -1) return text.length
  lineStart += 1
  while (lineStart < text.length) {
    let contentStart = lineStart
    while (text[contentStart] === " " && contentStart - lineStart < 3) contentStart += 1
    if (text[contentStart] === marker && countRun(text, contentStart, marker) >= runLength) {
      const newline = text.indexOf("\n", contentStart)
      const lineEnd = newline === -1 ? text.length : newline
      const trailing = text.slice(contentStart + countRun(text, contentStart, marker), lineEnd)
      if (/^[ \t]*$/.test(trailing)) return newline === -1 ? text.length : newline + 1
    }
    const newline = text.indexOf("\n", lineStart)
    if (newline === -1) return text.length
    lineStart = newline + 1
  }
  return text.length
}


/** 渲染前剥掉平台内部提醒（跳过代码区间：写在反引号里讨论的标记不算）。 */
export function stripSystemReminders(text: string): string {
  const protectedRanges = findCodeRanges(text)
  const isProtected = (index: number) => protectedRanges.some(([start, end]) => index >= start && index < end)

  const incompleteMatch = INCOMPLETE_SYSTEM_REMINDER_RE.exec(text)
  const truncated =
    incompleteMatch && !isProtected(incompleteMatch.index) ? text.slice(0, incompleteMatch.index) : text

  return truncated.replace(SYSTEM_REMINDER_RE, (match: string, offset: number) =>
    isProtected(offset) ? match : "",
  )
}

/** Keep inline formatting markers from being consumed by URL autolinking. */
export function normalizeAdjacentUrlFormatting(value: string): string {
  const protectedSegments: string[] = []
  const protectedValue = value.replace(/(`{1,3}[\s\S]*?`{1,3}|\[[^\]]*\]\([^)]*\))/g, (segment) => {
    const index = protectedSegments.push(segment) - 1
    return `blade-url-protected-${index}-marker`
  })
  const normalized = protectedValue.replace(
    /(\*\*|__|~~|\*|_)(https?:\/\/[^\s<>]+?)\1(?=[\s。，、！？；：,.!?;:]|$)/g,
    (_, marker: string, url: string) => `${marker}[${url}](<${url}>)${marker}`,
  )
  return normalized.replace(/blade-url-protected-(\d+)-marker/g, (_, index: string) => protectedSegments[Number(index)])
}

