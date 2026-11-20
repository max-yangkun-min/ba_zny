import { MoreHorizontal } from "lucide-react"
import { Popover } from "radix-ui"
import { type ReactNode, useState } from "react"

export type ComposerControl = "upload" | "reference" | "voice" | "model" | "mode" | "workspace"
export interface ComposerPlacement { direct: ComposerControl[]; more: ComposerControl[] }
const originalOrder: ComposerControl[] = ["upload", "reference", "voice", "model", "mode", "workspace"]
/** The unchanged original arrangement keeps the existing compact controls. */
export function hasCustomComposerPlacement(placement?: ComposerPlacement): placement is ComposerPlacement {
  return Boolean(placement && (placement.more.length || placement.direct.length !== originalOrder.length || placement.direct.some((id, index) => id !== originalOrder[index])))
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
  const more = placement.more.filter((id) => controls[id])
  return <div className="flex min-w-0 flex-wrap items-center gap-1" aria-label="输入选项">
    {placement.direct.filter((id) => controls[id]).map((id) => <div key={id} data-composer-control={id}>{controls[id]}</div>)}
    {more.length || moreContent ? <Popover.Root open={open} onOpenChange={setOpen}><Popover.Trigger asChild>
      <button type="button" aria-label="更多" title="更多" className="inline-flex h-8 items-center gap-1 rounded-full px-2 text-xs text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"><MoreHorizontal size={17} /><span className="hidden sm:inline">更多</span></button>
    </Popover.Trigger><Popover.Portal><Popover.Content side="top" align="start" sideOffset={8} collisionPadding={12} className="z-40 max-h-[70vh] w-[min(320px,calc(100vw-2rem))] overflow-y-auto rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-2 text-[hsl(var(--popover-foreground))] shadow-lg [&_[data-composer-label]]:inline">
      {more.map((id) => <div key={id} data-composer-control={id}>{controls[id]}</div>)}
      {moreContent}
    </Popover.Content></Popover.Portal></Popover.Root> : null}
  </div>
}
