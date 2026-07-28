import { Loader2 } from "lucide-react"
import { flushSync } from "react-dom"

export function startMobileFactoryNavigation(prepare: () => void, open: () => void) {
  flushSync(prepare)
  window.requestAnimationFrame(open)
}

export function MobileFactoryNavigationLoading() {
  return (
    <div className="absolute inset-0 z-[60] grid place-items-center bg-[hsl(var(--background))]">
      <div className="flex flex-col items-center gap-3 text-xs text-[hsl(var(--muted-foreground))]">
        <Loader2 size={20} className="animate-spin text-[hsl(var(--primary))]" />
        <span>正在打开会话...</span>
      </div>
    </div>
  )
}
