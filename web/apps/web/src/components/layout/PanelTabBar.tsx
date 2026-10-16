import { cn } from "@/lib/utils"
import { Tabs, TabsList, TabsTrigger } from "@blade-hq/ui/composites/tabs"
import type { LucideIcon } from "lucide-react"

export function PanelTabBar({
  items,
  value,
  onValueChange,
}: {
  items: { id: string; label: string; icon: LucideIcon }[]
  value: string
  onValueChange: (value: string) => void
}) {
  return (
    <Tabs value={value} onValueChange={onValueChange} className="bg-[hsl(var(--muted))/0.7] px-4 py-3">
      <TabsList className="mx-auto flex w-fit items-center gap-1 rounded-xl border border-border bg-[hsl(var(--background))/0.92] p-1 shadow-[var(--swf-shadow-overlay)]">
        {items.map(({ id, label, icon: Icon }) => {
          const isActive = value === id
          return (
            <TabsTrigger
              key={id}
              value={id}
              className={cn(
                "flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium transition-colors",
                isActive ? "bg-card text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              <Icon size={14} className={isActive ? "text-foreground" : "text-muted-foreground"} />
              <span>{label}</span>
            </TabsTrigger>
          )
        })}
      </TabsList>
    </Tabs>
  )
}
