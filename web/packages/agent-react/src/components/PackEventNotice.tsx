import { BellRing } from "lucide-react"

export function PackEventNotice({ title }: { title: string }) {
  return (
    <div data-pack-event className="my-3 flex items-center gap-2 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.35)] px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">
      <BellRing size={14} className="shrink-0" aria-hidden="true" />
      <span>{title}</span>
    </div>
  )
}
