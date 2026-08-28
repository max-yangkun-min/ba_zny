import { resolveEffectiveTheme, useUiStore } from "@/agent"
import { cn } from "@/lib/utils"
import { APP_VERSION } from "@/lib/app-version"
import { BrandLogos, useBrandLogoState } from "./BrandLogos"

/**
 * 侧栏顶部品牌区：默认 Logo（没配置自定义/co-branding Logo）时用纯图标 +
 * 右侧上下堆叠的"领铄智能／版本号"，不再用一整张带文字的 wordmark 图。
 * 配置了自定义品牌 Logo 时不套这个布局——那张图是客户自己上传的整图，
 * 不该被我们的品牌名文字覆盖，退回 `BrandLogos` 原样整图展示。
 */
export function SidebarBrandMark({ className }: { className?: string }) {
  const { usesDefault } = useBrandLogoState()
  const theme = useUiStore((state) => state.theme)
  const effectiveTheme = resolveEffectiveTheme(theme)

  if (!usesDefault) {
    return <BrandLogos variant="sidebar" className={className} />
  }

  return (
    <span className={cn("inline-flex min-w-0 items-center gap-2", className)} aria-label="品牌标识">
      <img
        src={effectiveTheme === "dark" ? "/images/logo-icon-dark.png" : "/images/logo-icon.png"}
        alt=""
        aria-hidden="true"
        className="h-7 w-7 shrink-0 object-contain"
      />
      <span className="flex min-w-0 flex-col justify-center leading-none">
        <span className="truncate text-[13px] font-semibold text-[hsl(var(--foreground))]">
          领铄智能
        </span>
        <span className="mt-0.5 truncate font-mono text-[10px] leading-none text-[hsl(var(--muted-foreground))] opacity-70">
          {APP_VERSION}
        </span>
      </span>
    </span>
  )
}
