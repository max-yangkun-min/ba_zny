import { catalogSelectedClass } from "./catalog-layout"
import type { ReactNode } from "react"
import { ChevronRight } from "lucide-react"
import { cn } from "@/lib/utils"
import {
  groupCount,
  itemCount,
  type CatalogCounts,
  type CatalogFocus,
  type CatalogGroup,
} from "./taxonomy"

export function CategoryRail({
  label,
  groups,
  counts,
  focus,
  openId,
  onFocus,
  onOpen,
  className,
}: {
  label: string
  groups: CatalogGroup[]
  counts: Record<string, CatalogCounts>
  focus: CatalogFocus | null
  openId: string
  onFocus: (focus: CatalogFocus | null) => void
  onOpen: (groupId: string) => void
  className?: string
}) {
  const allOn = !focus
  return (
    <nav aria-label={label} className={cn("w-[220px] shrink-0 space-y-2", className)}>
      <RailButton pressed={allOn} disabled={false} onClick={() => onFocus(null)}>
        全部
      </RailButton>
      {groups.map((group) => {
        const total = groupCount(counts, group.id)
        const empty = total <= 0
        const leaf = group.other === true
        const open = !leaf && openId === group.id && !empty
        const groupOn = focus?.groupId === group.id && !focus.itemId
        return (
          <section key={group.id} className="rounded-lg border border-border bg-card">
            <button
              type="button"
              disabled={empty}
              aria-expanded={leaf ? undefined : open}
              aria-pressed={leaf ? groupOn : undefined}
              className={cn(
                "flex w-full items-center gap-1.5 px-3 py-2 text-left text-[13px]",
                empty ? "cursor-default text-muted-foreground/50" : "text-foreground",
                groupOn && catalogSelectedClass,
              )}
              onClick={() => {
                if (empty) return
                if (leaf) {
                  onFocus({ groupId: group.id, itemId: "" })
                  onOpen("")
                  return
                }
                const wasOpen = openId === group.id
                onFocus({ groupId: group.id, itemId: "" })
                onOpen(groupOn && wasOpen ? "" : group.id)
              }}
            >
              {leaf ? (
                <span className="w-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <ChevronRight size={14} className={cn("shrink-0 transition-transform", open && "rotate-90")} aria-hidden="true" />
              )}
              <span className="min-w-0 flex-1 truncate">{group.name}</span>
              <span className="shrink-0 tabular-nums">{total}</span>
            </button>
            {open ? (
              <div className="space-y-0.5 px-2 pt-2 pb-2">
                <RailButton
                  pressed={groupOn}
                  pressedTone="text"
                  disabled={false}
                  onClick={() => onFocus({ groupId: group.id, itemId: "" })}
                >
                  全部
                </RailButton>
                {group.items.map((item) => {
                  const count = itemCount(counts, group.id, item.id)
                  const itemEmpty = count <= 0
                  const on = focus?.groupId === group.id && focus.itemId === item.id
                  return (
                    <RailButton
                      key={item.id}
                      pressed={on}
                      disabled={itemEmpty}
                      onClick={() => onFocus({ groupId: group.id, itemId: item.id })}
                    >
                      <span className="min-w-0 flex-1 truncate">{item.name}</span>
                      <span className="shrink-0 tabular-nums">{count}</span>
                    </RailButton>
                  )
                })}
              </div>
            ) : null}
          </section>
        )
      })}
    </nav>
  )
}

function RailButton({
  pressed,
  disabled,
  onClick,
  children,
  pressedTone = "fill",
}: {
  pressed: boolean
  disabled: boolean
  onClick: () => void
  children: ReactNode
  pressedTone?: "fill" | "text"
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px]",
        disabled
          ? "cursor-default text-muted-foreground/50"
          : pressed
            ? pressedTone === "text"
              ? "font-medium text-primary"
              : cn(catalogSelectedClass, "font-medium")
            : "text-foreground hover:bg-muted",
      )}
    >
      {children}
    </button>
  )
}
