import { resolveEffectiveTheme, useUiStore } from "@/agent"
import { cn } from "@/lib/utils"
import { BrandLogos, useBrandLogoState } from "../layout/BrandLogos"

/**
 * 首页问候语上方的品牌标识。判定逻辑（有没有配置自定义/co-branding Logo）
 * 复用 useBrandLogoState，不在这里另写一份——和 SidebarBrandMark 是同一份
 * 判定逻辑的两处消费方。默认 Logo 用图标 + 双语文字的组合（参照沙盒浏览器
 * 内置导航页那份既有排版），配置了自定义品牌 Logo 时退回 BrandLogos 原样
 * 整图展示。
 */
export function HomeBrandMark({ className }: { className?: string }) {
  const { usesDefault } = useBrandLogoState()
  const theme = useUiStore((state) => state.theme)
  const effectiveTheme = resolveEffectiveTheme(theme)

  if (!usesDefault) {
    return <BrandLogos variant="prominent" className={cn("mx-auto", className)} />
  }

  return (
    <span className={cn("inline-flex items-center gap-3", className)} aria-label="品牌标识">
      <img
        src={effectiveTheme === "dark" ? "/images/logo-icon-dark.png" : "/images/logo-icon.png"}
        alt=""
        aria-hidden="true"
        className="h-[72px] w-[72px] shrink-0 object-contain"
      />
      <span className="flex flex-col items-start justify-center leading-tight">
        <span className="text-[22px] font-semibold text-[hsl(var(--brand))]">Blade AI</span>
        <span className="text-[22px] font-semibold text-[hsl(var(--foreground))]">领铄智能</span>
      </span>
    </span>
  )
}
