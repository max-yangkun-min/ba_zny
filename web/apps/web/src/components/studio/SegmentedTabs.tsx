import { ToggleGroup, ToggleGroupItem } from "@blade-hq/ui/components/toggle-group"
import { cn } from "@blade-hq/ui/lib/utils"
import type { ReactNode } from "react"

export interface SegmentedTabItem<T extends string> {
  value: T
  label: ReactNode
}

export function SegmentedTabs<T extends string>({
  value,
  onValueChange,
  items,
  className,
  itemClassName,
  "aria-label": ariaLabel,
}: {
  value: T
  onValueChange: (value: T) => void
  items: ReadonlyArray<SegmentedTabItem<T>>
  className?: string
  itemClassName?: string
  "aria-label"?: string
}) {
  return (
    <ToggleGroup
      type="single"
      value={value}
      onValueChange={(next) => {
        if (next) onValueChange(next as T)
      }}
      aria-label={ariaLabel}
      className={cn("inline-flex items-center gap-0 rounded border border-border p-0.5 text-xs", className)}
    >
      {items.map((item) => (
        <ToggleGroupItem
          key={item.value}
          value={item.value}
          className={cn(
            "h-auto min-w-0 rounded px-2 py-1 text-xs font-normal text-muted-foreground hover:bg-transparent hover:text-muted-foreground data-[state=on]:bg-muted data-[state=on]:text-foreground data-[state=on]:hover:bg-muted data-[state=on]:hover:text-foreground",
            itemClassName,
          )}
        >
          {item.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}
