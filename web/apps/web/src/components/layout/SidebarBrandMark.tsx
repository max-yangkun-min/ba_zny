import { cn } from "@/lib/utils"
import { APP_VERSION } from "@/lib/app-version"
import { BrandLogoImages, useBrandLogoState } from "./BrandLogos"

export function SidebarBrandMark({ className }: { className?: string }) {
  const logoState = useBrandLogoState()
  const { branding, usesImageLayout, usesTextIdentity, primaryLogoUrl, onUrlError } = logoState

  if (usesImageLayout && !usesTextIdentity) {
    return <BrandLogoImages logoState={logoState} variant="sidebar" className={className} />
  }

  return (
    <span className={cn("inline-flex min-w-0 items-center gap-2", className)} aria-label="品牌标识">
      {usesImageLayout ? (
        <BrandLogoImages logoState={logoState} variant="sidebar" />
      ) : (
        <img
          src={primaryLogoUrl}
          alt=""
          aria-hidden="true"
          className="h-7 w-7 shrink-0 object-contain"
          onError={() => onUrlError(primaryLogoUrl)}
        />
      )}
      <span className="flex min-w-0 flex-col justify-center leading-none">
        <span className="truncate text-[13px] font-semibold text-foreground">
          {branding.name}
        </span>
        <span className="mt-0.5 truncate font-mono text-[10px] leading-none text-muted-foreground opacity-70">
          {APP_VERSION}
        </span>
      </span>
    </span>
  )
}
