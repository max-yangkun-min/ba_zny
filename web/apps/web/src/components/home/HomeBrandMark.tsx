import { cn } from "@/lib/utils"
import { BrandLogoImages, useBrandLogoState } from "../layout/BrandLogos"

/**
 * 首页问候语上方的品牌标识。判定逻辑（有没有配置自定义/co-branding Logo）
 * 复用 useBrandLogoState，不在这里另写一份——和 SidebarBrandMark 是同一份
 * 判定逻辑的两处消费方。默认 Logo 用图标 + 双语文字的组合；配置了自定义名称时，
 * 即使同时配置了自定义或联合品牌 Logo，也保留动态文字。
 */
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
        <span className="text-[22px] font-semibold text-[hsl(var(--foreground))]">
          {branding.name}
        </span>
      </span>
    </span>
  )
}
