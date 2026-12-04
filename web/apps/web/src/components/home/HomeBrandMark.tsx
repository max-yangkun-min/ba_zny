import { cn } from "@/lib/utils"
import { BrandLogoImages, useBrandLogoState } from "../layout/BrandLogos"

/**
 * badge 是身份标记，例如某个入口的运行时。它挂在品牌名右侧而不是标题里，
 * 因为标题描述的是当下要做什么，而入口决定的是这个会话能做什么。
 */
export function HomeBrandMark({ className, badge }: { className?: string; badge?: string }) {
  const logoState = useBrandLogoState()
  const { branding, usesImageLayout, usesTextIdentity, primaryLogoUrl, onUrlError } = logoState

  if (usesImageLayout && !usesTextIdentity) {
    // A diagram-only brand draws its own wordmark, so the badge sits beside the
    // image rather than inside it. Dropping it here would make the label appear
    // or vanish depending on which branding a deployment uses.
    return (
      <span className={cn("inline-flex items-center gap-3", className)}>
        <BrandLogoImages logoState={logoState} variant="prominent" />
        {badge ? (
          <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium leading-none text-muted-foreground">
            {badge}
          </span>
        ) : null}
      </span>
    )
  }

  return (
    <span className={cn("inline-flex items-center gap-3", className)} aria-label="品牌标识">
      {usesImageLayout ? (
        <BrandLogoImages logoState={logoState} variant="prominent" />
      ) : (
        <img
          src={primaryLogoUrl}
          alt=""
          aria-hidden="true"
          className="h-[72px] w-[72px] shrink-0 object-contain"
          onError={() => onUrlError(primaryLogoUrl)}
        />
      )}
      <span className="flex flex-col items-start justify-center leading-tight">
        <span className="flex items-center gap-2">
          <span className="text-[22px] font-semibold text-[hsl(var(--brand))]">
            {branding.productName}
          </span>
          {badge ? (
            <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium leading-none text-muted-foreground">
              {badge}
            </span>
          ) : null}
        </span>
        <span className="text-[22px] font-semibold text-foreground">
          {branding.name}
        </span>
      </span>
    </span>
  )
}
