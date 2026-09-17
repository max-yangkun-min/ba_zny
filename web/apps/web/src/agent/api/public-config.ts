import { useQuery } from "@tanstack/react-query"
import { apiFetch } from "./client"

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
  theme: "blue",
}

export const publicConfigQueryKey = ["public-config", "agent"] as const
export const PUBLIC_CONFIG_REFRESH_INTERVAL = 30_000
export const PUBLIC_ASSET_RECOVERY_INTERVAL = PUBLIC_CONFIG_REFRESH_INTERVAL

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

export function usePublicConfig(): PublicConfig {
  const query = useQuery({
    queryKey: publicConfigQueryKey,
    queryFn: fetchPublicConfig,
    staleTime: 5 * 60 * 1000,
    retry: shouldRetryPublicConfig,
    refetchInterval: PUBLIC_CONFIG_REFRESH_INTERVAL,
    refetchIntervalInBackground: false,
  })
  return query.data ?? EMPTY_PUBLIC_CONFIG
}

export function useAgentAppearance(): AgentAppearance {
  return selectAgentAppearance(usePublicConfig())
}
