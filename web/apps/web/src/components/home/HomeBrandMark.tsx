import { cn } from "@/lib/utils"
import { BrandLogoImages, useBrandLogoState } from "../layout/BrandLogos"

export function HomeBrandMark({ className }: { className?: string }) {
  const logoState = useBrandLogoState()
  const { branding, usesImageLayout, usesTextIdentity, primaryLogoUrl, onUrlError } = logoState

  if (usesImageLayout && !usesTextIdentity) {
    return (
      <BrandLogoImages
        logoState={logoState}
        variant="prominent"
        className={cn("mx-auto", className)}
      />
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
        <span className="text-[22px] font-semibold text-[hsl(var(--brand))]">
          {branding.productName}
        </span>
        <span className="text-[22px] font-semibold text-foreground">
          {branding.name}
        </span>
      </span>
    </span>
  )
}
