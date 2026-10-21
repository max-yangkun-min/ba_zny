import { useQuery, useQueries } from "@tanstack/react-query"
import { apiFetch, apiFetchResponse } from "./client"
import { useEffect, useState } from "react"
import { useAuthStore } from "../stores/auth-store"

interface PublicConfigResponse {
  version?: unknown
  values?: unknown
  assets?: unknown
}

export interface PublicConfigAsset {
  url: string | null
}

export interface PublicConfig {
  version: number
  values: Record<string, unknown>
  assets: Record<string, PublicConfigAsset>
}

export interface AgentAppearance {
  name: string
  productName: string
  browserTitle: string
  logoUrl: string
  faviconUrl: string
  softwareFactoryTitle: string
  softwareFactoryLogoUrl: string
  skillEditorTitle: string
  skillEditorLogoUrl: string
  theme: string
}

export const EMPTY_PUBLIC_CONFIG: PublicConfig = {
  version: 1,
  values: {},
  assets: {},
}

export const DEFAULT_AGENT_APPEARANCE: AgentAppearance = {
  name: "领铄智能",
  productName: "Blade AI",
  browserTitle: "Blade Agent",
  logoUrl: "/images/logo-icon.png",
  faviconUrl: "/images/scenes/assistant.png",
  softwareFactoryTitle: "软件工厂",
  softwareFactoryLogoUrl: "/images/scenes/software-factory.png",
  skillEditorTitle: "技能开发",
  skillEditorLogoUrl: "/images/scenes/skill-editor.png",
  theme: "blue",
}

export const publicConfigQueryKey = ["public-config", "agent"] as const
export const PUBLIC_CONFIG_REFRESH_INTERVAL = 5 * 60_000
export { PUBLIC_ASSET_RECOVERY_INTERVAL } from "@/lib/public-assets"

function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function optionalSameOriginPath(value: unknown): string | null {
  if (typeof value !== "string") return null
  const path = value.trim()
  if (!path.startsWith("/") || path.startsWith("//")) return null
  try {
    const base = new URL("https://agent.invalid")
    return new URL(path, base).origin === base.origin ? path : null
  } catch {
    return null
  }
}

function nonEmpty(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback
}

export function normalizePublicConfig(value?: PublicConfigResponse | null): PublicConfig {
  const values = objectRecord(value?.values)
  const rawAssets = objectRecord(value?.assets)
  const assets = Object.fromEntries(
    Object.entries(rawAssets).map(([key, asset]) => [
      key,
      { url: optionalSameOriginPath(objectRecord(asset).url) },
    ]),
  )
  const version =
    typeof value?.version === "number" && Number.isInteger(value.version) && value.version > 0
      ? value.version
      : 1
  return { version, values, assets }
}

export function selectAgentAppearance(config: PublicConfig): AgentAppearance {
  const { values, assets } = config
  return {
    name: nonEmpty(values.name, DEFAULT_AGENT_APPEARANCE.name),
    productName: nonEmpty(values.product_name, DEFAULT_AGENT_APPEARANCE.productName),
    browserTitle: nonEmpty(values.browser_title, DEFAULT_AGENT_APPEARANCE.browserTitle),
    logoUrl: assets.logo_url?.url ?? DEFAULT_AGENT_APPEARANCE.logoUrl,
    faviconUrl: assets.favicon_url?.url ?? DEFAULT_AGENT_APPEARANCE.faviconUrl,
    softwareFactoryTitle: nonEmpty(
      values.software_factory_title,
      DEFAULT_AGENT_APPEARANCE.softwareFactoryTitle,
    ),
    softwareFactoryLogoUrl:
      assets.software_factory_logo_url?.url ?? DEFAULT_AGENT_APPEARANCE.softwareFactoryLogoUrl,
    skillEditorTitle: nonEmpty(
      values.skill_editor_title,
      DEFAULT_AGENT_APPEARANCE.skillEditorTitle,
    ),
    skillEditorLogoUrl:
      assets.skill_editor_logo_url?.url ?? DEFAULT_AGENT_APPEARANCE.skillEditorLogoUrl,
    theme: nonEmpty(values.theme, DEFAULT_AGENT_APPEARANCE.theme),
  }
}

export async function fetchPublicConfig(): Promise<PublicConfig> {
  return normalizePublicConfig(await apiFetch<PublicConfigResponse>("/api/config/public"))
}

export function shouldRetryPublicConfig(failureCount: number, error: unknown): boolean {
  const status = (error as { status?: number })?.status
  if (typeof status === "number" && status >= 400 && status < 500) return false
  return failureCount < 2
}

const publicConfigQueryOptions = {
  queryKey: publicConfigQueryKey,
  queryFn: fetchPublicConfig,
  staleTime: PUBLIC_CONFIG_REFRESH_INTERVAL,
  retry: shouldRetryPublicConfig,
  retryOnMount: false,
}

/**
 * 读公开配置。这里**不能**写 `refetchInterval`：react-query 的定时器是每个 observer
 * 各起一个（`QueryObserver#updateRefetchInterval` 的 `setInterval` 挂在 observer 上，
 * 且无视 staleTime），而这个 hook 同时被 App、BrandingThemeProvider、useSceneBranding、
 * 页头 / 侧栏的 BrandLogos 等六七处消费——写在这里就变成六七个相位错开的定时器，
 * 表现为 `/api/config/public` 每几秒就被请求一次。轮询只由下面的单点 owner 负责。
 */
export function usePublicConfig(): PublicConfig {
  const query = useQuery(publicConfigQueryOptions)
  return query.data ?? EMPTY_PUBLIC_CONFIG
}

export function usePublicConfigAutoRefresh(): void {
  useQuery({
    ...publicConfigQueryOptions,
    refetchInterval: PUBLIC_CONFIG_REFRESH_INTERVAL,
    refetchIntervalInBackground: false,
  })
}

export function useAgentAppearance(): AgentAppearance {
  return selectAgentAppearance(usePublicConfig())
}

export function useEffectivePublicConfig(): PublicConfig {
  const userId = useAuthStore((state) => state.user?.id)
  const query = useQuery({ queryKey: ["effective-config", userId], queryFn: async () => normalizePublicConfig(await apiFetch<PublicConfigResponse>("/api/config/effective")), enabled: Boolean(userId), staleTime: PUBLIC_CONFIG_REFRESH_INTERVAL, retry: shouldRetryPublicConfig })
  return query.data ?? EMPTY_PUBLIC_CONFIG
}
export function selectCoBrandingUrls(config: PublicConfig): string[] {
  const refs = Array.isArray(config.values.logos) ? config.values.logos : []
  return refs.flatMap((key) => typeof key === "string" && config.assets[key]?.url ? [config.assets[key].url!] : [])
}

function combineImageBlobs(results: ReadonlyArray<{ data?: Blob }>): Blob[] {
  return results.flatMap((query) => query.data ? [query.data] : [])
}

/** Images need BladeClient too: an img element cannot carry the user's bearer token. */
export function useCoBrandingUrls(config: PublicConfig): string[] {
  const userId = useAuthStore((state) => state.user?.id)
  const urls = selectCoBrandingUrls(config)
  const blobs = useQueries({ combine: combineImageBlobs, queries: urls.map((url) => ({
    queryKey: ["co-brand-image", userId, url],
    queryFn: async () => {
      const response = await apiFetchResponse(url)
      if (!response.ok || !response.headers.get("content-type")?.startsWith("image/")) throw new Error("品牌图片暂不可用")
      return response.blob()
    },
    enabled: Boolean(userId), staleTime: PUBLIC_CONFIG_REFRESH_INTERVAL, retry: 2,
  })) })
  const identity = `${userId}:${urls.join("|")}`
  const [images, setImages] = useState<{ identity: string; urls: string[] }>({ identity: "", urls: [] })
  useEffect(() => {
    const objectUrls = blobs.map((blob) => URL.createObjectURL(blob))
    setImages({ identity, urls: objectUrls })
    return () => { for (const url of objectUrls) URL.revokeObjectURL(url) }
  }, [identity, blobs])
  return images.identity === identity ? images.urls : []
}
