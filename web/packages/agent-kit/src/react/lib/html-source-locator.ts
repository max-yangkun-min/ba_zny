export interface HtmlSourceLocatorElement {
  tag: string
  attributes?: Record<string, string>
  visibleText?: string
}

export interface HtmlSourceLocation {
  snippet?: string
  startLine?: number
  endLine?: number
  startColumn?: number
  endColumn?: number
  searchAnchors: string[]
  locatorConfidence: "high" | "medium" | "low"
  reason: string
}

const SNIPPET_LIMIT = 2000
const TEXT_ANCHOR_LIMIT = 120
const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
])

const STABLE_ATTRS = ["data-blade-id", "data-testid", "data-cy", "id"]

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase().replace(/[^a-z0-9:-]/g, "") || "*"
}

function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

function truncate(value: string, limit: number): string {
  if (value.length <= limit) return value
  return `${value.slice(0, Math.max(0, limit - 1))}…`
}

function lineColumnAt(content: string, index: number): { line: number; column: number } {
  const before = content.slice(0, Math.max(0, index))
  const lines = before.split("\n")
  return { line: lines.length, column: lines[lines.length - 1].length + 1 }
}

function buildTagPattern(tag: string, innerPattern: string): RegExp {
  const tagPart = tag === "*" ? "[a-zA-Z][\\w:-]*" : escapeRegExp(tag)
  return new RegExp(`<${tagPart}\\b(?=[^>]*${innerPattern})[^>]*>`, "gi")
}

function attrPattern(attr: string, value: string): string {
  const escapedAttr = escapeRegExp(attr)
  const escapedValue = escapeRegExp(value)
  return `\\b${escapedAttr}\\s*=\\s*(?:"${escapedValue}"|'${escapedValue}'|${escapedValue}(?=\\s|>|/))`
}

function collectMatches(pattern: RegExp, content: string): RegExpExecArray[] {
  const matches: RegExpExecArray[] = []
  pattern.lastIndex = 0
  let match = pattern.exec(content)
  while (match != null) {
    matches.push(match)
    if (match[0].length === 0) pattern.lastIndex += 1
    match = pattern.exec(content)
  }
  return matches
}

function findOpeningTagByAttr(
  content: string,
  tag: string,
  attr: string,
  value: string,
): { index: number; text: string } | null {
  if (!value.trim()) return null
  const matches = collectMatches(buildTagPattern(tag, attrPattern(attr, value)), content)
  if (matches.length !== 1) return null
  return { index: matches[0].index, text: matches[0][0] }
}

function findOpeningTagNearText(content: string, tag: string, visibleText: string) {
  const text = normalizeText(visibleText)
  if (!text || text.length > TEXT_ANCHOR_LIMIT) return null
  const textMatches = collectMatches(new RegExp(escapeRegExp(text), "g"), normalizeText(content))
  if (textMatches.length !== 1) return null

  // Use the original content index when possible. This intentionally handles the common
  // generated/static HTML case; whitespace-normalized misses simply fall back to anchors.
  const originalIndex = content.indexOf(text)
  if (originalIndex < 0) return null
  const normalizedTag = normalizeTag(tag)
  const tagPart = normalizedTag === "*" ? "[a-zA-Z][\\w:-]*" : escapeRegExp(normalizedTag)
  const openPattern = new RegExp(`<${tagPart}\\b[^>]*>`, "gi")
  let candidate: RegExpExecArray | null = null
  let match = openPattern.exec(content)
  while (match != null) {
    if (match.index > originalIndex) break
    candidate = match
    match = openPattern.exec(content)
  }
  if (!candidate) return null
  return { index: candidate.index, text: candidate[0] }
}

function findSnippetEnd(content: string, start: number, tag: string, openingText: string): number {
  const openingEnd = start + openingText.length
  const normalizedTag = normalizeTag(tag)
  if (VOID_TAGS.has(normalizedTag) || openingText.endsWith("/>")) return openingEnd
  const closePattern = new RegExp(`</${escapeRegExp(normalizedTag)}>`, "i")
  const closeMatch = closePattern.exec(content.slice(openingEnd))
  if (!closeMatch) return openingEnd
  return openingEnd + closeMatch.index + closeMatch[0].length
}

function buildSnippet(content: string, start: number, tag: string, openingText: string) {
  const rawEnd = findSnippetEnd(content, start, tag, openingText)
  const boundedEnd = Math.min(rawEnd, start + SNIPPET_LIMIT)
  const snippet = content.slice(start, boundedEnd)
  const startPos = lineColumnAt(content, start)
  const endPos = lineColumnAt(content, boundedEnd)
  return {
    snippet: rawEnd > boundedEnd ? `${snippet}…` : snippet,
    startLine: startPos.line,
    endLine: endPos.line,
    startColumn: startPos.column,
    endColumn: endPos.column,
  }
}

export function locateHtmlElementSource(
  html: string,
  element: HtmlSourceLocatorElement,
): HtmlSourceLocation {
  const tag = normalizeTag(element.tag)
  const attributes = element.attributes ?? {}
  const visibleText = normalizeText(element.visibleText ?? "")
  const searchAnchors: string[] = []

  for (const attr of STABLE_ATTRS) {
    const value = attributes[attr]
    if (!value) continue
    searchAnchors.push(`${attr}="${truncate(value, TEXT_ANCHOR_LIMIT)}"`)
    const found = findOpeningTagByAttr(html, tag, attr, value)
    if (found) {
      return {
        ...buildSnippet(html, found.index, tag, found.text),
        searchAnchors,
        locatorConfidence: "high",
        reason: `${attr} 可唯一定位`,
      }
    }
  }

  const ariaLabel = attributes["aria-label"]
  if (ariaLabel) {
    searchAnchors.push(`aria-label="${truncate(ariaLabel, TEXT_ANCHOR_LIMIT)}"`)
    const found = findOpeningTagByAttr(html, tag, "aria-label", ariaLabel)
    if (found) {
      return {
        ...buildSnippet(html, found.index, tag, found.text),
        searchAnchors,
        locatorConfidence: "medium",
        reason: "aria-label 可唯一定位",
      }
    }
  }

  if (visibleText) {
    searchAnchors.push(`text="${truncate(visibleText, TEXT_ANCHOR_LIMIT)}"`)
    const found = findOpeningTagNearText(html, tag, visibleText)
    if (found) {
      return {
        ...buildSnippet(html, found.index, tag, found.text),
        searchAnchors,
        locatorConfidence: "medium",
        reason: "可见文字可唯一定位",
      }
    }
  }

  return {
    searchAnchors,
    locatorConfidence: "low",
    reason: "未能在源 HTML 中唯一定位，需结合文件内容人工核对",
  }
}
