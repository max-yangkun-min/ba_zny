import type { LucideIcon } from "lucide-react"
import { forwardRef, type ButtonHTMLAttributes } from "react"

const SIZES = {
  sm: { box: "h-6 w-6", icon: 14 },
  md: { box: "h-8 w-8", icon: 16 },
  lg: { box: "h-9 w-9", icon: 18 },
} as const

const VARIANTS = {
  plain: "rounded-[8px]",
  outlined: "rounded-full border border-[hsl(var(--swf-line-main))]",
  solid:
    "rounded-full bg-primary text-primary-foreground hover:bg-[hsl(var(--swf-primary-hover))]",
} as const

const TONES = {
  default:
    "text-secondary-foreground hover:bg-[hsl(var(--swf-fill-light))] hover:text-foreground",
  strong: "text-foreground hover:bg-[hsl(var(--swf-fill-light))]",
  danger:
    "text-secondary-foreground hover:bg-[hsl(var(--swf-danger-soft))] hover:text-[hsl(var(--swf-danger))]",
} as const

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: LucideIcon
  label: string
  size?: keyof typeof SIZES
  variant?: keyof typeof VARIANTS
  tone?: keyof typeof TONES
  active?: boolean
  iconClassName?: string
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  {
    icon: Icon,
    label,
    size = "md",
    variant = "plain",
    tone = "default",
    active = false,
    className = "",
    iconClassName,
    ...rest
  },
  ref,
) {
  const { box, icon } = SIZES[size]
  const isSolid = variant === "solid"
  const stateClass = isSolid
    ? ""
    : active
      ? "bg-[hsl(var(--swf-fill-main))] text-foreground"
      : TONES[tone]
  return (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      title={label}
      className={`grid ${box} shrink-0 place-items-center ${VARIANTS[variant]} transition-colors duration-[120ms] ease-out disabled:pointer-events-none disabled:opacity-40 ${stateClass} ${className}`}
      {...rest}
    >
      <Icon size={icon} strokeWidth={2} className={iconClassName} aria-hidden="true" />
    </button>
  )
})
