import { forwardRef, useCallback, useImperativeHandle, useState } from "react"
import type { SkillSuggestionItem } from "./extensions/skill-mention"

export interface SkillCompletionMenuProps {
  items: SkillSuggestionItem[]
  command: (item: SkillSuggestionItem) => void
}

export interface SkillCompletionMenuRef {
  onKeyDown: (event: KeyboardEvent) => boolean
}

export const SkillCompletionMenu = forwardRef<SkillCompletionMenuRef, SkillCompletionMenuProps>(
  function SkillCompletionMenu({ command, items }, ref) {
    const [rawSelectedIndex, setRawSelectedIndex] = useState(0)
    const selectedIndex = items.length === 0 ? 0 : Math.min(rawSelectedIndex, items.length - 1)

    const handleSelect = useCallback(
      (item: SkillSuggestionItem) => {
        command(item)
      },
      [command],
    )

    useImperativeHandle(
      ref,
      () => ({
        onKeyDown: (event: KeyboardEvent) => {
          if (event.key === "ArrowDown") {
            event.preventDefault()
            if (items.length > 0) {
              setRawSelectedIndex((current) => (current + 1) % items.length)
            }
            return true
          }

          if (event.key === "ArrowUp") {
            event.preventDefault()
            if (items.length > 0) {
              setRawSelectedIndex((current) => (current - 1 + items.length) % items.length)
            }
            return true
          }

          if (event.key === "Enter") {
            event.preventDefault()
            const item = items[selectedIndex]
            if (item) {
              handleSelect(item)
            }
            return true
          }

          if (event.key === "Escape") {
            return false
          }

          return false
        },
      }),
      [handleSelect, items, selectedIndex],
    )

    return (
      <div className="max-h-64 overflow-y-auto rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] py-1 shadow-lg">
        {items.length === 0 ? (
          <div className="px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">
            没有匹配的技能
          </div>
        ) : (
          items.map((item, index) => (
            <button
              key={item.skillId}
              ref={(element) => {
                if (element && index === selectedIndex) {
                  element.scrollIntoView({ block: "nearest" })
                }
              }}
              type="button"
              onMouseDown={(event) => {
                event.preventDefault()
                handleSelect(item)
              }}
              className={`flex w-full flex-col gap-0.5 px-3 py-1.5 text-left transition-colors ${
                index === selectedIndex
                  ? "bg-[hsl(var(--accent))] text-[hsl(var(--accent-foreground))]"
                  : "text-[hsl(var(--popover-foreground))] hover:bg-[hsl(var(--accent))]"
              }`}
            >
              <span className="text-sm font-medium">{item.skillId}</span>
              <span className="text-xs text-[hsl(var(--muted-foreground))]">
                {item.description}
              </span>
            </button>
          ))
        )}
      </div>
    )
  },
)
