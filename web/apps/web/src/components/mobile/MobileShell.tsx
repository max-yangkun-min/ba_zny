import { PanelLeft } from "lucide-react"
import { type ReactNode, useState } from "react"
import { MobileSessionDrawer } from "./MobileSessionDrawer"
import { useMobileViewportHeight } from "./use-mobile-viewport-height"

interface MobileShellProps {
  title?: ReactNode
  actions?: ReactNode
  children: ReactNode
}

export function MobileShell({ title, actions, children }: MobileShellProps) {
  const [drawerOpen, setDrawerOpen] = useState(false)
  const shellRef = useMobileViewportHeight<HTMLDivElement>()

  return (
    <div
      ref={shellRef}
      className="mobile-shell flex min-h-0 flex-col overflow-hidden bg-[hsl(var(--background))] text-[hsl(var(--foreground))]"
    >
      <header
        className="flex shrink-0 items-center gap-1 border-b border-[hsl(var(--border))] px-1"
        style={{ paddingTop: "env(safe-area-inset-top)" }}
      >
        <button
          type="button"
          aria-label="展开左侧栏"
          onClick={() => setDrawerOpen(true)}
          className="grid h-11 w-11 shrink-0 place-items-center rounded-lg text-[hsl(var(--muted-foreground))]"
        >
          <PanelLeft size={20} />
        </button>
        <div className="min-w-0 flex-1 truncate text-center text-sm font-medium">{title}</div>
        <div className="flex h-11 min-w-11 shrink-0 items-center justify-end">{actions}</div>
      </header>

      <main className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</main>

      <MobileSessionDrawer open={drawerOpen} onOpenChange={setDrawerOpen} />
    </div>
  )
}
