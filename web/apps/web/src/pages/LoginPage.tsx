import { useConfigStore } from "@/stores/config-store"
import { authApi, getBaseUrl, useAuthStore } from "@blade-hq/agent-kit/react"
import { Settings, Zap } from "lucide-react"
import { useCallback, useEffect, useState } from "react"

const OAUTH_PROVIDER_LABELS: Record<string, string> = {
  casdoor: "统一登录",
}

function getProviderLabel(provider: string) {
  return OAUTH_PROVIDER_LABELS[provider] ?? `${provider} 登录`
}

function getPostAuthRedirect(backendUrl: string) {
  const next = new URLSearchParams(window.location.search).get("next")?.trim()
  if (!next) {
    return null
  }

  const allowedOrigins = new Set([window.location.origin])
  if (backendUrl) {
    try {
      allowedOrigins.add(new URL(backendUrl, window.location.origin).origin)
    } catch {
      // Ignore invalid backend URL and fall back to current origin only.
    }
  }

  try {
    const target = new URL(next, window.location.origin)
    if (!["http:", "https:"].includes(target.protocol)) {
      return null
    }
    if (!allowedOrigins.has(target.origin)) {
      return null
    }
    if (target.origin === window.location.origin) {
      return `${target.pathname}${target.search}${target.hash}`
    }
    return target.toString()
  } catch {
    return null
  }
}

function getRequestedNextTarget(backendUrl: string) {
  const explicitNext = getPostAuthRedirect(backendUrl)
  if (explicitNext) {
    return explicitNext
  }

  if (window.location.pathname.startsWith("/auth/callback/")) {
    return null
  }

  const currentUrl = new URL(window.location.href)
  const relativeTarget = `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`
  if (relativeTarget === "/" || currentUrl.pathname === "/login") {
    return window.location.origin
  }
  return currentUrl.toString()
}

export function LoginPage() {
  const [showServerConfig, setShowServerConfig] = useState(false)
  const [providers, setProviders] = useState<Array<{ name: string; authorize_url: string }>>([])
  const [providersLoading, setProvidersLoading] = useState(true)
  const [providersError, setProvidersError] = useState<string | null>(null)
  const configBackendUrl = useConfigStore((s) => s.backendUrl)
  const configInitialized = useConfigStore((s) => s.initialized)
  const [backendUrl, setBackendUrl] = useState(configBackendUrl)
  const loading = useAuthStore((s) => s.loading)

  useEffect(() => {
    if (configInitialized) {
      setBackendUrl(configBackendUrl)
    }
  }, [configInitialized, configBackendUrl])

  useEffect(() => {
    if (!configInitialized) {
      return
    }

    const requestBackendUrl = configBackendUrl.trim()
    let cancelled = false
    setProvidersLoading(true)
    setProvidersError(null)

    void authApi
      .getProviders()
      .then((result) => {
        if (cancelled || useConfigStore.getState().backendUrl.trim() !== requestBackendUrl) {
          return
        }
        setProviders(result.providers)

        // 只有一个 provider 时自动跳转（SSO 免登：OAuth 服务器有 session 则直接回跳）
        if (result.providers.length === 1) {
          const provider = result.providers[0]
          const resolvedBackendUrl =
            requestBackendUrl.replace(/\/$/, "") ||
            getBaseUrl().trim().replace(/\/$/, "") ||
            window.location.origin
          const authorizeUrl = new URL(provider.authorize_url, resolvedBackendUrl || window.location.origin)
          const next = getRequestedNextTarget(resolvedBackendUrl)
          if (next) {
            authorizeUrl.searchParams.set("next", next)
          }
          window.location.href = authorizeUrl.toString()
          return
        }
      })
      .catch((fetchError: Error) => {
        if (cancelled || useConfigStore.getState().backendUrl.trim() !== requestBackendUrl) {
          return
        }
        setProviders([])
        setProvidersError(fetchError.message)
      })
      .finally(() => {
        if (!cancelled) {
          setProvidersLoading(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [configInitialized, configBackendUrl])

  const applyBackendUrl = () => {
    useConfigStore.getState().setBackendUrl(backendUrl.replace(/\/$/, ""))
  }

  const applyDisabled = loading || !configInitialized

  const handleOAuthLogin = useCallback((provider: { name: string; authorize_url: string }) => {
    const resolvedBackendUrl =
      configBackendUrl.trim().replace(/\/$/, "") ||
      getBaseUrl().trim().replace(/\/$/, "") ||
      window.location.origin
    const authorizeUrl = new URL(provider.authorize_url, resolvedBackendUrl || window.location.origin)
    const next = getRequestedNextTarget(resolvedBackendUrl)
    if (next) {
      authorizeUrl.searchParams.set("next", next)
    }
    window.location.href = authorizeUrl.toString()
  }, [configBackendUrl])

  return (
    <div className="flex min-h-screen items-center justify-center bg-[hsl(var(--background))]">
      <div className="w-full max-w-sm space-y-6 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-8">
        <div className="flex flex-col items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[hsl(var(--primary))]">
            <Zap size={18} className="text-[hsl(var(--primary-foreground))]" fill="currentColor" />
          </div>
          <h1 className="text-xl font-semibold text-[hsl(var(--foreground))]">登录 Blade</h1>
        </div>
        <div className="flex flex-col gap-4">
          {providers.length > 0 && (
            <div className="flex flex-col gap-3">
              {providers.map((provider) => (
                <button
                  key={provider.name}
                  type="button"
                  onClick={() => handleOAuthLogin(provider)}
                  disabled={loading || providersLoading || !configInitialized}
                  className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2.5 text-sm font-medium text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {getProviderLabel(provider.name)}
                </button>
              ))}
            </div>
          )}

          {providersError && (
            <p className="rounded-lg bg-[hsl(var(--destructive)/0.1)] px-3 py-2 text-sm text-[hsl(var(--destructive))]">
              {providersError}
            </p>
          )}

          {!providersLoading && providers.length === 0 && (
            <p className="rounded-lg border border-[hsl(var(--border))] px-3 py-2 text-sm text-[hsl(var(--muted-foreground))]">
              当前服务器未启用可用的登录方式
            </p>
          )}
        </div>

        <div className="border-t border-[hsl(var(--border))] pt-4">
          <button
            type="button"
            onClick={() => setShowServerConfig(!showServerConfig)}
            className="flex w-full items-center justify-center gap-1.5 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
          >
            <Settings size={12} />
            服务器配置
          </button>
          {showServerConfig && (
            <div className="mt-3 flex flex-col gap-2">
              <label
                htmlFor="backendUrl"
                className="text-xs font-medium text-[hsl(var(--muted-foreground))]"
              >
                后端地址
              </label>
              <div className="flex gap-2">
                <input
                  id="backendUrl"
                  type="url"
                  placeholder="例如 https://api.example.com"
                  value={backendUrl}
                  onChange={(e) => setBackendUrl(e.target.value)}
                  className="min-w-0 flex-1 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--input))] px-3 py-2 text-xs text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] focus:border-[hsl(var(--ring))] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={applyBackendUrl}
                  disabled={applyDisabled}
                  className="shrink-0 rounded-lg bg-[hsl(var(--secondary))] px-3 py-2 text-xs font-medium text-[hsl(var(--secondary-foreground))] transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  应用
                </button>
              </div>
              <p className="text-[10px] text-[hsl(var(--muted-foreground))]">
                填写后端服务的完整地址（含协议），留空则使用当前域名
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
