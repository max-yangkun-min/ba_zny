import { Plus } from "lucide-react"
import { HoverRowActions } from "../common/HoverRowActions"

export function TopicAddButton({ onAdd }: { onAdd: () => void }) {
  return <button type="button" className="inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-border bg-card px-2 py-1 text-xs text-foreground shadow-sm hover:bg-accent" onClick={(event) => { event.stopPropagation(); onAdd() }}><Plus size={13} />添加到对话</button>
}

/** Keep the action over the row so hidden controls never shorten its title. */
export function TopicAddToChat({ onAdd }: { onAdd: () => void }) {
  return <HoverRowActions className="pr-1"><TopicAddButton onAdd={onAdd} /></HoverRowActions>
}
