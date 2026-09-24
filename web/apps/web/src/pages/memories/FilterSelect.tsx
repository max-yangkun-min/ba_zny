import { Select, SelectContent, SelectTrigger, SelectValue } from "@blade-hq/ui/composites/select"
import type { ReactNode } from "react"

/**
 * 「全部」选项在下拉里的值。Radix SelectItem 不允许空字符串做值，
 * 而筛选状态一直用 "" 表示不筛选，所以这里在进出下拉时互相映射，对外语义不变。
 */
export const FILTER_ALL = "__all__"

export function FilterSelect({
  value,
  onValueChange,
  children,
}: {
  value: string
  onValueChange: (value: string) => void
  children: ReactNode
}) {
  return (
    <Select
      value={value === "" ? FILTER_ALL : value}
      onValueChange={(next) => onValueChange(next === FILTER_ALL ? "" : next)}
    >
      <SelectTrigger className="!h-[38px] rounded-lg border-border/80 bg-card px-3 text-sm text-foreground focus:border-ring focus-visible:ring-0 dark:bg-card dark:hover:bg-card">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>{children}</SelectContent>
    </Select>
  )
}
