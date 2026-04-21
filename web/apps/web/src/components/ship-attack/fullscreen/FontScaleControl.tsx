import { Minus, Plus, Type } from "lucide-react"
import { FONT_SCALES, useFontScaleStore } from "./font-scale-store"

export function FontScaleControl() {
  const scale = useFontScaleStore((s) => s.scale)
  const bump = useFontScaleStore((s) => s.bump)
  const setScale = useFontScaleStore((s) => s.setScale)

  const minReached = scale === FONT_SCALES[0]
  const maxReached = scale === FONT_SCALES[FONT_SCALES.length - 1]

  return (
    <div className="flex items-center gap-1 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-1 py-0.5 text-[hsl(var(--muted-foreground))]">
      <Type size={12} className="mr-0.5 shrink-0" />
      <button
        type="button"
        onClick={() => bump(-1)}
        disabled={minReached}
        title="字号减小"
        className="flex h-6 w-6 items-center justify-center rounded transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-40"
      >
        <Minus size={12} />
      </button>
      <button
        type="button"
        onClick={() => setScale(1)}
        title="恢复默认字号"
        className="min-w-[2.25rem] rounded px-1 text-[11px] tabular-nums transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
      >
        {Math.round(scale * 100)}%
      </button>
      <button
        type="button"
        onClick={() => bump(1)}
        disabled={maxReached}
        title="字号增大"
        className="flex h-6 w-6 items-center justify-center rounded transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-40"
      >
        <Plus size={12} />
      </button>
    </div>
  )
}
