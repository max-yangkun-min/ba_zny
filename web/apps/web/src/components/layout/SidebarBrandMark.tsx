import { cn } from "@/lib/utils"
import { APP_VERSION } from "@/lib/app-version"
import { BrandLogoImages, useBrandLogoState } from "./BrandLogos"

/**
 * 侧栏顶部品牌区：默认 Logo（没配置自定义/co-branding Logo）时用纯图标 +
 * 右侧上下堆叠的"领铄智能／版本号"，不再用一整张带文字的 wordmark 图。
 * 仅配置自定义品牌 Logo 时原样展示整图；名称也已自定义时，在图片旁继续显示
 * 动态名称，避免 Logo 配置意外吞掉名称配置。
 */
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
        <span className="truncate text-[13px] font-semibold text-[hsl(var(--foreground))]">
          {branding.name}
        </span>
        <span className="mt-0.5 truncate font-mono text-[10px] leading-none text-[hsl(var(--muted-foreground))] opacity-70">
          {APP_VERSION}
        </span>
      </span>
    </span>
  )
}
