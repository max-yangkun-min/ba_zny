import { type ReactNode, useSyncExternalStore } from "react"
import { ChevronRight } from "lucide-react"
import { Popover } from "radix-ui"

const narrowQuery = "(max-width: 639px)"
function subscribeToViewport(onChange: () => void) {
  const media = window.matchMedia(narrowQuery)
  media.addEventListener("change", onChange)
  return () => media.removeEventListener("change", onChange)
}
const isNarrowViewport = () => window.matchMedia(narrowQuery).matches

/** Composer submenus keep forms/search usable and flip into the viewport on narrow screens. */
export function InputActionSubmenu({ label, icon, open, onOpenChange, children, disabled = false }: {
  label: string
  icon: ReactNode
  open: boolean
  onOpenChange: (open: boolean) => void
  children: ReactNode
  disabled?: boolean
}) {
  const narrow = useSyncExternalStore(subscribeToViewport, isNarrowViewport, () => false)
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>
        <button type="button" disabled={disabled}
          onClick={(event) => { event.preventDefault(); onOpenChange(true) }}
          onPointerEnter={(event) => { if (event.pointerType === "mouse" && !disabled) onOpenChange(true) }}
          onKeyDown={(event) => { if (event.key === "ArrowRight") { event.preventDefault(); onOpenChange(true) } }}
          className="flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-left text-sm text-[hsl(var(--popover-foreground))] outline-none hover:bg-[hsl(var(--accent))] focus-visible:bg-[hsl(var(--accent))] disabled:opacity-50 data-[state=open]:bg-[hsl(var(--accent))]">
          {icon}<span>{label}</span><ChevronRight size={14} className="ml-auto" aria-hidden="true" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content side={narrow ? "bottom" : "right"} align="start" sideOffset={8} collisionPadding={12}
          aria-label={label}
          onEscapeKeyDown={(event) => event.stopPropagation()}
          onKeyDown={(event) => { if (event.key === "ArrowLeft" && !(event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement)) { event.preventDefault(); onOpenChange(false) } }}
          className="z-50 max-h-[min(70vh,var(--radix-popover-content-available-height))] w-[min(320px,calc(100vw-2rem))] overflow-y-auto rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-1 text-xs text-[hsl(var(--popover-foreground))] shadow-[var(--swf-shadow-overlay)] outline-none">
          {children}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
