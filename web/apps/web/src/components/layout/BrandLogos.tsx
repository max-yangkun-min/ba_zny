import { apiFetch, resolveEffectiveTheme, useAuthStore, useUiStore } from "@/agent"
import { cn } from "@/lib/utils"
import { useQuery } from "@tanstack/react-query"
import { useMemo, useState } from "react"

interface UserConfigValue {
  key: string
  value: unknown
}

interface BrandLogosProps {
  className?: string
  compact?: boolean
  variant?: "header" | "sidebar" | "prominent"
}

interface FailedLogoState {
  configIdentity: string
  urls: Set<string>
}

export function parseLogoUrls(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => {
    if (typeof item !== "string") return false
    try {
      const url = new URL(item)
      return url.protocol === "http:" || url.protocol === "https:"
    } catch {
      return false
    }
  })
}

const logoSizeClasses = {
  header: "h-7 max-w-[112px]",
  sidebar: "h-5 max-w-[72px]",
  prominent: "h-10 max-w-[132px]",
} as const

/**
 * 品牌 Logo 的判定逻辑（有没有配置自定义/co-branding Logo、用哪张默认图）只在这里写一份，
 * `BrandLogos` 和侧栏顶部的 `SidebarBrandMark` 都复用它——不允许各自重新查一遍
 * `/api/users/me/config/logos` 或各写一份 usesDefault 判断。
 */
export function useBrandLogoState({ compact = false }: { compact?: boolean } = {}) {
  const userId = useAuthStore((state) => state.user?.id)
  const theme = useUiStore((state) => state.theme)
  const effectiveTheme = resolveEffectiveTheme(theme)
  const [failed, setFailed] = useState<FailedLogoState>(() => ({
    configIdentity: "",
    urls: new Set(),
  }))
  const query = useQuery({
    queryKey: ["user-config", userId, "logos"],
    queryFn: () => apiFetch<UserConfigValue>("/api/users/me/config/logos"),
    enabled: Boolean(userId),
    // 取不到时先兜底默认 Logo（data 为空 → usesDefault）。瞬时故障（网络 / 5xx）
    // 自动重试几次以便服务恢复后切回真 Logo；4xx（如未配置 Logo 的 404）立即回落，不空转。
    retry: (failureCount, error) => {
      const status = (error as { status?: number })?.status
      if (typeof status === "number" && status >= 400 && status < 500) return false
      return failureCount < 2
    },
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 5000),
    staleTime: 5 * 60 * 1000,
  })
  const configuredUrls = useMemo(() => parseLogoUrls(query.data?.value), [query.data?.value])
  const configIdentity = configuredUrls.join("\n")
  const failedUrls = failed.configIdentity === configIdentity ? failed.urls : new Set<string>()
  const availableUrls = configuredUrls.filter((url) => !failedUrls.has(url))
  const visibleUrls = compact ? availableUrls.slice(0, 1) : availableUrls
  const usesDefault = compact || visibleUrls.length === 0
  const urls = usesDefault
    ? [compact || effectiveTheme !== "dark" ? "/images/logo.png" : "/images/logo-dark.png"]
    : visibleUrls

  return {
    urls,
    usesDefault,
    effectiveTheme,
    onUrlError: (url: string) =>
      setFailed((current) => {
        const next = current.configIdentity === configIdentity ? new Set(current.urls) : new Set<string>()
        next.add(url)
        return { configIdentity, urls: next }
      }),
  }
}

export function BrandLogos({
  className,
  compact = false,
  variant = "header",
}: BrandLogosProps) {
  const { urls, usesDefault, onUrlError } = useBrandLogoState({ compact })
  const isCoBranded = urls.length > 1

  return (
    <span
      className={cn(
        "inline-flex max-w-full min-w-0 items-center",
        isCoBranded && "gap-2",
      )}
      aria-label="品牌标识"
    >
      {urls.map((url, index) => (
        <span key={`${url}-${index}`} className="contents">
          {index > 0 ? (
            <span
              className="h-5 w-px shrink-0 bg-[hsl(var(--border))]"
              aria-hidden="true"
            />
          ) : null}
          <span
            className={cn(
              "flex min-w-0 items-center justify-center",
              compact ? "shrink-0" : "shrink",
            )}
          >
            <img
              src={url}
              alt={usesDefault ? "Blade AI" : `品牌 Logo ${index + 1}`}
              className={cn(
                "block w-auto object-contain",
                compact ? "max-w-none shrink-0 object-left" : "shrink",
                logoSizeClasses[variant],
                className,
              )}
              onError={usesDefault ? undefined : () => onUrlError(url)}
            />
          </span>
        </span>
      ))}
    </span>
  )
}
