import { type ReactNode, useRef, useState } from "react"
import { createPortal } from "react-dom"

interface ChipTooltipProps {
  content: string
  children: ReactNode
}

function ChipTooltip({ content, children }: ChipTooltipProps) {
  const triggerRef = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)

  const rect = visible ? triggerRef.current?.getBoundingClientRect() : null

  return (
    <div
      ref={triggerRef}
      onMouseEnter={() => setVisible(true)}
      onMouseLeave={() => setVisible(false)}
    >
      {children}
      {visible &&
        rect &&
        createPortal(
          <div
            className="pointer-events-none fixed z-[99999] max-h-48 max-w-80 overflow-auto whitespace-pre-wrap rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--popover))] px-3 py-2 text-xs leading-relaxed text-[hsl(var(--popover-foreground))] shadow-xl"
            style={{
              top: rect.top - 8,
              left: Math.min(rect.left, window.innerWidth - 340),
              transform: "translateY(-100%)",
            }}
          >
            {content}
          </div>,
          document.body,
        )}
    </div>
  )
}

export interface ChipProps {
  label: ReactNode
  detail?: string
  tooltip?: string
  color: "cyan" | "amber"
  onRemove?: () => void
  onClick?: () => void
  disabled?: boolean
}

const colorMap = {
  cyan: {
    border: "border-cyan-400/20",
    bg: "bg-cyan-400/5",
    hoverBg: "hover:bg-cyan-400/10",
    label: "text-cyan-300/70",
  },
  amber: {
    border: "border-amber-400/20",
    bg: "bg-amber-400/5",
    hoverBg: "hover:bg-amber-400/10",
    label: "text-amber-300/70",
  },
}

export function Chip({
  label,
  detail,
  tooltip,
  color,
  onRemove,
  onClick,
  disabled,
}: ChipProps) {
  const colors = colorMap[color]

  const inner = (
    <div
      className={`group inline-flex items-center gap-1 rounded-md border ${colors.border} ${colors.bg} py-0.5 pl-2 pr-1 text-[11px] leading-tight transition-colors ${colors.hoverBg}`}
    >
      {onClick ? (
        <button
          type="button"
          onClick={onClick}
          className="inline-flex items-center gap-1"
        >
          <span className={colors.label}>{label}</span>
          {detail && (
            <span className="text-[hsl(var(--muted-foreground))]">{detail}</span>
          )}
        </button>
      ) : (
        <>
          <span className={colors.label}>{label}</span>
          {detail && (
            <span className="max-w-[10ch] truncate text-[hsl(var(--muted-foreground))]">
              {detail}
            </span>
          )}
        </>
      )}
      {onRemove && (
        <button
          type="button"
          disabled={disabled}
          onClick={(e) => {
            e.stopPropagation()
            onRemove()
          }}
          className="ml-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[10px] text-[hsl(var(--muted-foreground))] opacity-0 [@media(hover:none)]:opacity-100 transition-opacity group-hover:opacity-100 hover:text-rose-300 disabled:cursor-not-allowed"
          aria-label="移除"
        >
          ×
        </button>
      )}
    </div>
  )

  if (tooltip) {
    return <ChipTooltip content={tooltip}>{inner}</ChipTooltip>
  }

  return inner
}
