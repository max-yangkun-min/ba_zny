import type { CSSProperties, ElementType } from "react"
import { memo, useMemo } from "react"
import { cn } from "../../lib/utils"

export interface TextShimmerProps {
  children: string
  as?: ElementType
  className?: string
  duration?: number
  spread?: number
}

/**
 * 参考 DeepSeek Harness TextShimmer：15° 斜切流光扫掠（105deg），
 * 直接使用语义 HSL 变量，确保浅色/深色主题与独立 SDK 宿主均清晰可见。
 */
const ShimmerComponent = ({
  children,
  as: Component = "span",
  className,
  duration = 2.1,
  spread = 2.4,
}: TextShimmerProps) => {
  const dynamicSpread = useMemo(
    () => Math.max(28, Math.round((children?.length ?? 0) * spread)),
    [children, spread],
  )

  return (
    <Component
      className={cn(
        "relative inline-block bg-[length:250%_100%,auto] bg-clip-text text-transparent",
        "[background-repeat:no-repeat,padding-box]",
        className,
      )}
      style={
        {
          "--spread": `${dynamicSpread}px`,
          backgroundImage:
            "linear-gradient(105deg, transparent calc(50% - var(--spread)), hsl(var(--foreground)) 49%, hsl(var(--primary)) 53%, transparent calc(50% + var(--spread))), linear-gradient(hsl(var(--muted-foreground)), hsl(var(--muted-foreground)))",
          backgroundPosition: "100% center",
          animation: `blade-shimmer-sweep ${duration}s linear infinite`,
        } as CSSProperties
      }
    >
      {children}
    </Component>
  )
}

export const Shimmer = memo(ShimmerComponent)
