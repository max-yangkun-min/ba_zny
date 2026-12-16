import { catalogSelectedClass } from "./catalog-layout"
import { cn } from "@/lib/utils"

export function PinButton({ pinned, onToggle }: { pinned: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={pinned}
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        onToggle()
      }}
      className={cn(
        "shrink-0 rounded px-1.5 py-0.5 text-[11px]",
        pinned ? catalogSelectedClass : "text-muted-foreground hover:bg-muted hover:text-foreground",
      )}
    >
      {pinned ? "取消置顶" : "置顶"}
    </button>
  )
}
