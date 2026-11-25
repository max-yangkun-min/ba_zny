import type { MiniappNavGroup } from "@/lib/nav-tabs"
import { cn } from "@/lib/utils"
import { Link } from "wouter"

export function MiniappSidebarGroup({ group, location, linkClass, rail }: {
  group: MiniappNavGroup
  location: string
  linkClass: string
  rail?: boolean
}) {
  return <div aria-label={group.name} className="w-full border-t border-sidebar-border pt-1">
    {!rail && <p className="px-2 py-1 text-xs text-muted-foreground">{group.name}</p>}
    {group.tabs.map((entry) => <Link key={entry.id} href={entry.href}
      title={entry.name} aria-label={entry.name}
      className={cn(linkClass, entry.matchPaths.includes(location) && "bg-sidebar-item-active text-foreground")}>
      <entry.Icon size={rail ? 16 : 18} aria-hidden="true" />
      {!rail && <span className="@max-[176px]:hidden min-w-0 flex-1 truncate">{entry.name}</span>}
    </Link>)}
  </div>
}
