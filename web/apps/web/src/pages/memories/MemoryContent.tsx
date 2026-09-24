import { useEffect, useRef, useState } from "react"

export function MemoryContent({
  content,
  expanded,
  onToggle,
}: {
  content: string
  expanded: boolean
  onToggle: () => void
}) {
  const contentRef = useRef<HTMLParagraphElement>(null)
  const [canExpand, setCanExpand] = useState(false)

  useEffect(() => {
    const element = contentRef.current
    if (!element) return
    if (!content) {
      setCanExpand(false)
      return
    }

    const updateCanExpand = () => {
      if (expanded) {
        setCanExpand(true)
        return
      }
      setCanExpand(element.scrollHeight > element.clientHeight + 1)
    }

    updateCanExpand()
    const observer = new ResizeObserver(updateCanExpand)
    observer.observe(element)
    return () => observer.disconnect()
  }, [content, expanded])

  return (
    <>
      <p
        ref={contentRef}
        className={`whitespace-pre-wrap break-words text-[15px] leading-7 text-foreground ${
          expanded ? "" : "line-clamp-4"
        }`}
      >
        {content}
      </p>
      {canExpand && (
        <button
          type="button"
          onClick={onToggle}
          className="mt-1 text-xs font-medium text-primary transition hover:opacity-80"
        >
          {expanded ? "收起" : "展开全文"}
        </button>
      )}
    </>
  )
}
