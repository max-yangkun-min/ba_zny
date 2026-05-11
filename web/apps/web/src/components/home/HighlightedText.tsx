import { Fragment, type ReactNode } from "react"

interface HighlightedTextProps {
  /** 待渲染的原始文本（已清洗）。 */
  text: string
  /** 高亮关键词；空字符串等同于不高亮。大小写不敏感匹配。 */
  query: string
  /** 命中部分包裹的 className，缺省给一个温和的黄色背景。 */
  highlightClassName?: string
}

/**
 * 把 ``text`` 里所有命中 ``query`` 的子串包成 ``<mark>``。
 *
 * 实现要点：
 * - 大小写不敏感（按 lower-case 索引查找原文位置，渲染时使用原文片段，
 *   保留原大小写）
 * - 不用 dangerouslySetInnerHTML，避免 XSS
 * - query 为空 / 仅空白时直接返回原文
 */
export function HighlightedText({
  text,
  query,
  highlightClassName = "rounded-sm bg-[hsl(var(--primary)/0.18)] px-0.5 text-[hsl(var(--foreground))]",
}: HighlightedTextProps) {
  const trimmed = query.trim()
  if (!trimmed) {
    return <>{text}</>
  }
  const lowerText = text.toLowerCase()
  const lowerQuery = trimmed.toLowerCase()
  const segments: ReactNode[] = []
  let cursor = 0
  while (cursor < text.length) {
    const idx = lowerText.indexOf(lowerQuery, cursor)
    if (idx < 0) {
      segments.push(<Fragment key={cursor}>{text.slice(cursor)}</Fragment>)
      break
    }
    if (idx > cursor) {
      segments.push(<Fragment key={cursor}>{text.slice(cursor, idx)}</Fragment>)
    }
    const end = idx + lowerQuery.length
    segments.push(
      <mark key={`mark-${idx}`} className={highlightClassName}>
        {text.slice(idx, end)}
      </mark>,
    )
    cursor = end
  }
  return <>{segments}</>
}
