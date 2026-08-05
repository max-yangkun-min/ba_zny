import type { LucideIcon } from "lucide-react"
import { forwardRef, type ButtonHTMLAttributes } from "react"

/**
 * 软件工厂的图标按钮（见仓库根 SWF_DESIGN.md §5.2）。
 *
 * 容器与图标尺寸成对固定，差值恒为偶数——奇偶不匹配时单边留白是 x.5px，
 * 图标内容盒落在半像素上，描边被反锯齿摊到相邻两列物理像素，看起来发虚且偏移。
 * 需要别的尺寸时改这里的 SIZES，不要在调用处用 className 覆盖宽高。
 */
const SIZES = {
  sm: { box: "h-6 w-6", icon: 14 },
  md: { box: "h-8 w-8", icon: 16 },
  lg: { box: "h-9 w-9", icon: 18 },
} as const

/**
 * 三种形态，对应 Manus 上实测到的三类图标按钮：
 * - plain：无底无框，工具栏和行内操作的默认选择，页面上最多。
 * - outlined：圆形 + 一圈描边，用于浮在内容上、需要自己交代边界的按钮
 *   （预览工具条、卡片右上角）。
 * - solid：近黑/近白实心圆，一屏最多一个的主操作。
 *
 * 悬停底用 --swf-fill-* 这组半透明填充，不用实色 accent：图标按钮经常浮在
 * 卡片、浮层、侧栏等不同底色上，实色底只在预期底色上对得上。
 */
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
  /** 同时用作 aria-label 与 title，必填。 */
  label: string
  size?: keyof typeof SIZES
  variant?: keyof typeof VARIANTS
  /** 只作用于 plain 与 outlined；solid 自带前景色，传了也不生效。 */
  tone?: keyof typeof TONES
  active?: boolean
  /** 图标自带动画时使用，例如加载中的 Loader2 传 "animate-spin"。 */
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
  // 选中态比悬停深一档（6% vs 4%），这样从选中项上划过去仍然是加深而不是变浅。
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
