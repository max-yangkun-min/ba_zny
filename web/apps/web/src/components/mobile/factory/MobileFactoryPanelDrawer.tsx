import { X } from "lucide-react"
import type { ReactNode } from "react"
import { Dialog as DialogPrimitive } from "radix-ui"

interface MobileFactoryPanelDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  side: "left" | "right"
  title: string
  showHeader?: boolean
  children: ReactNode
}

export function MobileFactoryPanelDrawer({
  open,
  onOpenChange,
  side,
  title,
  showHeader = true,
  children,
}: MobileFactoryPanelDrawerProps) {
  const positionClass = side === "left" ? "left-0" : "right-0"
  const widthClass = side === "left" ? "w-[min(84vw,320px)]" : "w-[min(96vw,520px)]"
  const closedClass =
    side === "left" ? "data-[state=closed]:-translate-x-full" : "data-[state=closed]:translate-x-full"

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/40 backdrop-blur-sm transition-opacity duration-(--motion-duration-slow) data-[state=closed]:opacity-0 data-[state=open]:opacity-100" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          className={`fixed inset-y-0 ${positionClass} ${widthClass} ${closedClass} z-50 flex flex-col overflow-hidden bg-[hsl(var(--background))] shadow-[var(--swf-shadow-overlay)] transition-transform duration-(--motion-duration-slow) data-[state=open]:translate-x-0`}
          style={{
            paddingTop: "env(safe-area-inset-top)",
            paddingBottom: "env(safe-area-inset-bottom)",
          }}
        >
          <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
          {showHeader ? (
            <div className="flex h-12 shrink-0 items-center justify-between border-b border-[hsl(var(--border))] px-3">
              <span className="text-sm font-semibold text-[hsl(var(--foreground))]">{title}</span>
              <DialogPrimitive.Close
                aria-label={`关闭${title}`}
                className="grid h-11 w-11 place-items-center rounded-[8px] text-[hsl(var(--muted-foreground))]"
              >
                <X size={18} />
              </DialogPrimitive.Close>
            </div>
          ) : null}
          <div
            className={`min-h-0 flex-1 overflow-hidden [&>aside]:w-full ${
              side === "right" ? "factory-mobile-panel" : ""
            }`}
          >
            {children}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
