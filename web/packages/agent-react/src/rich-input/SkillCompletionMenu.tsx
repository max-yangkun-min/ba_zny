import { skillDisplayName } from "../chat/lib/skill-name"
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

    const commandItems = items.filter((item) => item.type === "command")
    const workflowItems = items.filter((item) => item.type === "workflow")
    const skillItems = items.filter((item) => item.type === "skill")

    return (
      <div className="max-h-64 overflow-y-auto rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] py-1 shadow-[var(--swf-shadow-overlay)]">
        {items.length === 0 ? (
          <div className="px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">
            没有匹配的命令或技能
          </div>
        ) : (
          <div>
            {commandItems.length > 0 ? (
              <div className="px-2 pb-1 pt-1">
                <div className="px-1 pb-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-[hsl(var(--muted-foreground))]">
                  命令
                </div>
                {commandItems.map((item, index) => (
                  <button
                    key={item.id}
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
                    className={`flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                      index === selectedIndex
                        ? "bg-[hsl(var(--accent))] text-[hsl(var(--accent-foreground))]"
                        : "text-[hsl(var(--popover-foreground))] hover:bg-[hsl(var(--accent))]"
                    }`}
                  >
                    <span className="pt-0.5 text-sm">↻</span>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="text-sm font-medium">{item.label}</span>
                      <span className="text-xs text-[hsl(var(--muted-foreground))]">
                        {item.description}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            ) : null}
            {workflowItems.length > 0 ? (
              <div className="px-2 pb-1 pt-1">
                <div className="px-1 pb-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-[hsl(var(--muted-foreground))]">
                  工作流
                </div>
                {workflowItems.map((item, wfIndex) => {
                  const index = commandItems.length + wfIndex
                  return (
                    <button
                      key={`wf:${item.name}`}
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
                      className={`flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                        index === selectedIndex
                          ? "bg-[hsl(var(--accent))] text-[hsl(var(--accent-foreground))]"
                          : "text-[hsl(var(--popover-foreground))] hover:bg-[hsl(var(--accent))]"
                      }`}
                    >
                      <span className="pt-0.5 text-sm">⚙</span>
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="text-sm font-medium">{item.displayName}</span>
                        <span className="text-xs text-[hsl(var(--muted-foreground))]">{item.description || "运行这个工作流"}</span>
                      </span>
                    </button>
                  )
                })}
              </div>
            ) : null}
            {skillItems.length > 0 ? (
              <div className="px-2 pb-1 pt-1">
                <div className="px-1 pb-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-[hsl(var(--muted-foreground))]">
                  技能
                </div>
                {skillItems.map((item, skillIndex) => {
                  const index = commandItems.length + workflowItems.length + skillIndex
                  return (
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
                      className={`flex w-full flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left transition-colors ${
                        index === selectedIndex
                          ? "bg-[hsl(var(--accent))] text-[hsl(var(--accent-foreground))]"
                          : "text-[hsl(var(--popover-foreground))] hover:bg-[hsl(var(--accent))]"
                      }`}
                    >
                      <span className="flex items-center gap-1.5">
                        <span className="text-sm font-medium">{skillDisplayName(item)}</span>
                        {/* 未安装的 Hub 技能选中后要多走一步安装，先让用户看见。 */}
                        {item.installed === false ? (
                          <span className="shrink-0 rounded-full bg-[hsl(var(--muted))] px-1.5 py-px text-[10px] text-[hsl(var(--muted-foreground))]">
                            未安装
                          </span>
                        ) : null}
                      </span>
                      <span className="text-xs text-[hsl(var(--muted-foreground))]">
                        {item.description}
                      </span>
                    </button>
                  )
                })}
              </div>
            ) : null}
          </div>
        )}
      </div>
    )
  },
)
