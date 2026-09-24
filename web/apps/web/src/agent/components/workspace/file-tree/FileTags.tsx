import { Tag } from "lucide-react"
import { cloneElement, isValidElement, type ReactElement, type ReactNode } from "react"

export function FileTagTooltip({ tags, children }: { tags?: string[]; children: ReactNode }) {
  const normalizedTags = normalizeDisplayTags(tags).filter((tag) => tag !== "AI 生成")
  if (normalizedTags.length === 0) return <>{children}</>
  const label = normalizedTags.join(", ")
  if (!isValidElement(children)) return children
  const element = children as ReactElement<{ title?: string }>
  return cloneElement(element, { title: label })
}

export function FileTagList({ tags }: { tags?: string[] }) {
  const normalizedTags = normalizeDisplayTags(tags).filter((tag) => tag !== "AI 生成")
  if (normalizedTags.length === 0) return null
  const label = normalizedTags.join(", ")
  return (
    <button
      type="button"
      className="ml-1 inline-flex size-4 shrink-0 items-center justify-center rounded-sm border-0 bg-transparent p-0 text-muted-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring"
      title={label}
      aria-label={`文件标签：${label}`}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <Tag aria-hidden="true" size={13} strokeWidth={1.8} />
    </button>
  )
}

function normalizeDisplayTags(tags?: string[]) {
  if (!tags) return []
  return tags.flatMap((tag) => {
    const trimmed = tag.trim()
    if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
      return trimmed ? [trimmed] : []
    }
    try {
      const parsed = JSON.parse(trimmed)
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [trimmed]
    } catch {
      return [trimmed]
    }
  })
}
