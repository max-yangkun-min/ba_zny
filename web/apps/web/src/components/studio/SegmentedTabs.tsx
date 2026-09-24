import { ToggleGroup, ToggleGroupItem } from "@blade-hq/ui/components/toggle-group"
import { cn } from "@blade-hq/ui/lib/utils"
import type { ReactNode } from "react"

export interface SegmentedTabItem<T extends string> {
  value: T
  label: ReactNode
}

/**
 * studio 里「二选一 / 多选一」的分段切换（流程/架构、信息/定义/运行）。
 * 基于 ToggleGroup：方向键切换、单选必有一项（再点当前项不会取消选中）。
 * 默认外观是细边框容器 + 选中项灰底；`className` / `itemClassName` 覆盖外观。
 */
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
            // 抵消 Toggle 默认的尺寸、字重与悬停底色，保持 studio 原有的紧凑外观。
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
