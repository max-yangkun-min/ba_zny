import { MoreHorizontal } from "lucide-react"
import { Popover } from "radix-ui"
import { type ReactNode, useState } from "react"

export type ComposerControl = "upload" | "reference" | "voice" | "model" | "mode" | "workspace"
export interface ComposerAction {
  id: string
  title: string
  icon?: ReactNode
  onSelect: () => void
  region: "direct" | "more"
  /** Position among visible controls, starting at zero. */
  index?: number
}
export interface ComposerControlPresentation {
  label?: string
  icon?: ReactNode
}
export interface ComposerPlacement {
  presentation?: Partial<Record<ComposerControl, ComposerControlPresentation>>
  direct: ComposerControl[]
  more: ComposerControl[]
  extra?: ComposerAction[]
}
const originalOrder: ComposerControl[] = ["upload", "reference", "voice", "model", "mode", "workspace"]
/**
 * Only real rearrangement (moves, reordering, renamed controls or extra actions) switches to
 * spread-out buttons. Hiding controls keeps the compact "+" menu; callers skip hidden controls.
 */
export function hasCustomComposerPlacement(placement?: ComposerPlacement): placement is ComposerPlacement {
  if (!placement) return false
  if (Object.keys(placement.presentation ?? {}).length || placement.extra?.length || placement.more.length) return true
  const positions = placement.direct.map((id) => originalOrder.indexOf(id))
  return positions.some((position, index) => position < 0 || (index > 0 && position <= positions[index - 1]))
}

/** Whether a control stays visible in the compact layout. No placement means everything is shown. */
export function isComposerControlShown(placement: ComposerPlacement | undefined, control: ComposerControl): boolean {
  return !placement || placement.direct.includes(control) || placement.more.includes(control)
}

export function ComposerControlMenu({ label, icon, children }: { label: string; icon: ReactNode; children: ReactNode }) {
  return <Popover.Root><Popover.Trigger asChild>
    <button type="button" aria-label={label} title={label} className="inline-flex h-8 shrink-0 items-center gap-1 rounded-full px-2 text-xs text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]">{icon}<span data-composer-label className="hidden sm:inline">{label}</span></button>
  </Popover.Trigger><Popover.Portal><Popover.Content side="top" align="start" sideOffset={8} collisionPadding={12} className="z-50 max-h-[70vh] w-[min(300px,calc(100vw-2rem))] overflow-y-auto rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-2 text-[hsl(var(--popover-foreground))] shadow-lg">{children}</Popover.Content></Popover.Portal></Popover.Root>
}

/** This only places controls. Hidden controls never change sending or tool capabilities. */
export function ComposerControls({ placement, controls, moreContent, children }: {
  placement?: ComposerPlacement
  controls: Partial<Record<ComposerControl, ReactNode>>
  /** Session actions that remain available independently of control placement. */
  moreContent?: ReactNode
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  if (!hasCustomComposerPlacement(placement)) return children
  const entriesFor = (region: "direct" | "more") => {
    const entries: { id: string; element: ReactNode }[] = placement[region].map((id) => ({ id, element: controls[id] }))
    for (const action of placement.extra ?? []) {
      if (action.region !== region) continue
      entries.splice(action.index ?? entries.length, 0, {
        id: action.id,
        element: <button type="button" title={action.title} onClick={() => {
          if (region === "more") setOpen(false)
          action.onSelect()
        }} className="inline-flex h-8 shrink-0 items-center gap-1 rounded-full px-2 text-xs hover:bg-[hsl(var(--accent))]">
          {action.icon}{action.title}
        </button>,
      })
    }
    return entries.flatMap(({ id, element }) => element ? [<div key={id} data-composer-control={id}>{element}</div>] : [])
  }
  const direct = entriesFor("direct")
  const more = entriesFor("more")
  return <div className="flex min-w-0 flex-wrap items-center gap-1" aria-label="输入选项">
    {direct}
    {more.length || moreContent ? <Popover.Root open={open} onOpenChange={setOpen}><Popover.Trigger asChild>
      <button type="button" aria-label="更多" title="更多" className="inline-flex h-8 items-center gap-1 rounded-full px-2 text-xs text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"><MoreHorizontal size={17} /><span className="hidden sm:inline">更多</span></button>
    </Popover.Trigger><Popover.Portal><Popover.Content side="top" align="start" sideOffset={8} collisionPadding={12} className="z-40 max-h-[70vh] w-[min(320px,calc(100vw-2rem))] overflow-y-auto rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-2 text-[hsl(var(--popover-foreground))] shadow-lg [&_[data-composer-label]]:inline">
      {more}
      {moreContent}
    </Popover.Content></Popover.Portal></Popover.Root> : null}
  </div>
}
