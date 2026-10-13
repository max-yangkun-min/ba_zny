import { apiFetch, resolveEffectiveTheme, useAuthStore, useUiStore } from "@/agent"
import {
  type AgentAppearance,
  DEFAULT_AGENT_APPEARANCE,
  useAgentAppearance,
} from "@/agent/api/public-config"
import { PUBLIC_ASSET_RECOVERY_INTERVAL } from "@/lib/public-assets"
import { cn } from "@/lib/utils"
import { useQuery } from "@tanstack/react-query"
import { useEffect, useMemo, useRef, useState } from "react"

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
  const items = Array.isArray(value) ? value : [value]
  return items.filter((item): item is string => {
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

export function resolveBrandLogoState({
  branding,
  configuredUrls,
  failedUrls,
  compact,
  effectiveTheme,
}: {
  branding: AgentAppearance
  configuredUrls: string[]
  failedUrls: ReadonlySet<string>
  compact: boolean
  effectiveTheme: "light" | "dark"
}) {
  const usesDefault = branding.logoUrl === DEFAULT_AGENT_APPEARANCE.logoUrl
  const serviceLogoUrls = usesDefault ? [] : [branding.logoUrl]
  const combinedUrls = [...new Set([...serviceLogoUrls, ...configuredUrls])]
  const availableUrls = combinedUrls.filter((url) => !failedUrls.has(url))
  const defaultIcon =
    effectiveTheme === "dark" ? "/images/logo-icon-dark.png" : DEFAULT_AGENT_APPEARANCE.logoUrl
  const primaryLogoUrl =
    !usesDefault && !failedUrls.has(branding.logoUrl) ? branding.logoUrl : defaultIcon
  const hasCoBranding = configuredUrls.some(
    (url) => !failedUrls.has(url) && (usesDefault || url !== branding.logoUrl),
  )
  const hasCustomServiceLogo = !usesDefault && !failedUrls.has(branding.logoUrl)
  const usesImageLayout = hasCustomServiceLogo || hasCoBranding
  const hasCustomNames =
    branding.name !== DEFAULT_AGENT_APPEARANCE.name ||
    branding.productName !== DEFAULT_AGENT_APPEARANCE.productName
  const usesTextIdentity = hasCustomNames
  const displayUrls =
    !usesDefault && failedUrls.has(branding.logoUrl)
      ? [defaultIcon, ...availableUrls]
      : availableUrls
  const urls = compact
    ? [primaryLogoUrl]
    : displayUrls.length > 0
      ? displayUrls
      : [effectiveTheme === "dark" ? "/images/logo-dark.png" : "/images/logo.png"]

  return {
    urls,
    usesDefault,
    hasCoBranding,
    usesImageLayout,
    usesTextIdentity,
    primaryLogoUrl,
  }
}

/**
 * 品牌 Logo 的判定逻辑（有没有配置自定义/co-branding Logo、用哪张默认图）只在这里写一份，
 * `BrandLogos` 和侧栏顶部的 `SidebarBrandMark` 都复用它——不允许各自重新查一遍
 * `/api/users/me/config/logos` 或各写一份 usesDefault 判断。
 */
export function useBrandLogoState({ compact = false }: { compact?: boolean } = {}) {
  const userId = useAuthStore((state) => state.user?.id)
  const branding = useAgentAppearance()
  const theme = useUiStore((state) => state.theme)
  const effectiveTheme = resolveEffectiveTheme(theme)
  const [failed, setFailed] = useState<FailedLogoState>(() => ({
    configIdentity: "",
    urls: new Set(),
  }))
  const query = useQuery({
    queryKey: ["user-config", userId, "logos"],
    queryFn: () => apiFetch<UserConfigValue>("/api/users/me/config/logos?optional=true"),
    enabled: Boolean(userId),
    // 取不到时先兜底默认 Logo（data 为空 → usesDefault）。瞬时故障（网络 / 5xx）
    // 自动重试几次以便服务恢复后切回真 Logo；权限等 4xx 立即回落，不空转。
    retry: (failureCount, error) => {
      const status = (error as { status?: number })?.status
      if (typeof status === "number" && status >= 400 && status < 500) return false
      return failureCount < 2
    },
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 5000),
    staleTime: 5 * 60 * 1000,
  })
  const configuredUrls = useMemo(() => parseLogoUrls(query.data?.value), [query.data?.value])
  const combinedUrls = [...new Set([branding.logoUrl, ...configuredUrls])]
  const configIdentity = combinedUrls.join("\n")
  const failedUrls = failed.configIdentity === configIdentity ? failed.urls : new Set<string>()
  const retryTimersRef = useRef(new Map<string, number>())
  useEffect(() => {
    if (!configIdentity) return
    const retryTimers = retryTimersRef.current
    return () => {
      for (const timer of retryTimers.values()) window.clearTimeout(timer)
      retryTimers.clear()
    }
  }, [configIdentity])
  const logoState = resolveBrandLogoState({
    branding,
    configuredUrls,
    failedUrls,
    compact,
    effectiveTheme,
  })

  return {
    branding,
    ...logoState,
    effectiveTheme,
    onUrlError: (url: string) => {
      setFailed((current) => {
        const next = current.configIdentity === configIdentity ? new Set(current.urls) : new Set<string>()
        next.add(url)
        return { configIdentity, urls: next }
      })
      if (retryTimersRef.current.has(url)) return
      const timer = window.setTimeout(() => {
        retryTimersRef.current.delete(url)
        setFailed((current) => {
          if (current.configIdentity !== configIdentity || !current.urls.has(url)) return current
          const next = new Set(current.urls)
          next.delete(url)
          return { configIdentity, urls: next }
        })
      }, PUBLIC_ASSET_RECOVERY_INTERVAL)
      retryTimersRef.current.set(url, timer)
    },
  }
}

export function BrandLogos({
  className,
  compact = false,
  variant = "header",
}: BrandLogosProps) {
  const logoState = useBrandLogoState({ compact })

  if (!compact && logoState.usesTextIdentity) {
    return (
      <span
        className={cn("inline-flex min-w-0 items-center gap-2", className)}
        aria-label="品牌标识"
      >
        {logoState.usesImageLayout ? (
          <BrandLogoImages logoState={logoState} variant={variant} />
        ) : (
          <img
            src={logoState.primaryLogoUrl}
            alt=""
            aria-hidden="true"
            className="h-7 w-7 shrink-0 object-contain"
            onError={() => logoState.onUrlError(logoState.primaryLogoUrl)}
          />
        )}
        <span className="flex min-w-0 flex-col justify-center leading-none">
          <span className="truncate text-xs font-semibold text-[hsl(var(--brand))]">
            {logoState.branding.productName}
          </span>
          <span className="mt-0.5 truncate text-[10px] text-foreground">
            {logoState.branding.name}
          </span>
        </span>
      </span>
    )
  }

  return (
    <BrandLogoImages
      logoState={logoState}
      className={className}
      compact={compact}
      variant={variant}
    />
  )
}

type BrandLogoImagesProps = BrandLogosProps & {
  logoState: Pick<
    ReturnType<typeof useBrandLogoState>,
    "branding" | "urls" | "usesDefault" | "onUrlError"
  >
}

export function BrandLogoImages({
  logoState: { branding, urls, usesDefault, onUrlError },
  className,
  compact = false,
  variant = "header",
}: BrandLogoImagesProps) {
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
              className="h-5 w-px shrink-0 bg-border"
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
              alt={usesDefault ? branding.productName : `品牌 Logo ${index + 1}`}
              className={cn(
                "block w-auto object-contain",
                compact ? "max-w-none shrink-0 object-left" : "shrink",
                logoSizeClasses[variant],
                className,
              )}
              onError={() => onUrlError(url)}
            />
          </span>
        </span>
      ))}
    </span>
  )
}
