import { cn } from "../../lib/utils"

export interface TurnNavItem {
  id: string
  title: string
}

interface TurnNavRailProps {
  items: TurnNavItem[]
  activeTurnId: string | null
  onSelectTurn: (turnId: string) => void
}

export function TurnNavRail({
  items,
  activeTurnId,
  onSelectTurn,
}: TurnNavRailProps) {
  if (items.length < 2) {
    return null
  }

  return (
    <nav
      aria-label="回合导航"
      className="absolute right-2 top-4 z-10 hidden flex-col items-end gap-0.5 md:flex"
    >
      {items.map((item, index) => {
        const isActive = item.id === activeTurnId

        return (
          <button
            key={item.id}
            type="button"
            onClick={() => onSelectTurn(item.id)}
            aria-current={isActive ? "true" : undefined}
            className="group relative flex h-3.5 items-center"
          >
            <span className="pointer-events-none absolute right-full mr-2 hidden max-w-48 truncate whitespace-nowrap rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--popover))] px-2.5 py-1.5 text-xs text-[hsl(var(--popover-foreground))] shadow-[var(--swf-shadow-overlay)] group-hover:block">
              {item.title || `第 ${index + 1} 轮`}
            </span>
            <span
              className={cn(
                "block rounded-full transition-colors",
                isActive
                  ? "h-1 w-5 bg-[hsl(var(--muted-foreground))]"
                  : "h-0.5 w-3 bg-[hsl(var(--muted-foreground)/0.3)] group-hover:h-1 group-hover:w-5 group-hover:bg-[hsl(var(--muted-foreground)/0.6)]",
              )}
            />
          </button>
        )
      })}
    </nav>
  )
}
