import { cn } from "@/lib/utils"
import { ChevronRight } from "lucide-react"
import type { ReactNode } from "react"

export function SidebarSectionHeader({
  label,
  expanded,
  onToggle,
  trailing,
}: {
  label: string
  expanded: boolean
  onToggle: () => void
  trailing?: ReactNode
}) {
  return (
    <div className="flex h-9 items-center gap-1 pr-0.5 text-[13px] font-medium text-muted-foreground">
      <button
        type="button"
        aria-expanded={expanded}
        title={`${expanded ? "收起" : "展开"}${label}`}
        onClick={onToggle}
        className="flex h-full min-w-0 flex-1 items-center gap-1 rounded-[8px] pl-2.5 pr-2 text-left hover:text-foreground"
      >
        {label}
        <ChevronRight
          size={14}
          aria-hidden="true"
          className={cn(
            "opacity-0 transition-[opacity,transform] group-hover/section:opacity-100 group-focus-within/section:opacity-100 [@media(hover:none)]:opacity-100",
            expanded && "rotate-90",
          )}
        />
      </button>
      {trailing}
    </div>
  )
}
