import { authApi, useAuthStore } from "@/agent"
import { Zap } from "lucide-react"
import { useCallback, useEffect, useState } from "react"

const OAUTH_PROVIDER_LABELS: Record<string, string> = {
  casdoor: "统一登录",
}

function getProviderLabel(provider: string) {
  return OAUTH_PROVIDER_LABELS[provider] ?? `${provider} 登录`
}

// OAuth 回跳只允许本站来源。内置 Web 固定连本站后端，禁止再用可配置的后端地址
// 扩大允许来源——那等于把「登录后跳到哪」交给一条可被覆盖的配置。
function getPostAuthRedirect() {
  const next = new URLSearchParams(window.location.search).get("next")?.trim()
  if (!next) {
    return null
  }

  try {
    const target = new URL(next, window.location.origin)
    if (!["http:", "https:"].includes(target.protocol)) {
      return null
    }
    if (target.origin !== window.location.origin) {
      return null
    }
    return `${target.pathname}${target.search}${target.hash}`
  } catch {
    return null
  }
}

function getRequestedNextTarget() {
  const explicitNext = getPostAuthRedirect()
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

function resolveAuthorizeUrl(provider: { authorize_url: string }) {
  return new URL(provider.authorize_url, window.location.origin)
}

export function LoginPage() {
  const [providers, setProviders] = useState<Array<{ name: string; authorize_url: string }>>([])
  const [providersLoading, setProvidersLoading] = useState(true)
  const [providersError, setProvidersError] = useState<string | null>(null)
  const loading = useAuthStore((s) => s.loading)

  useEffect(() => {
    let cancelled = false

    void authApi
      .getProviders()
      .then((result) => {
        if (cancelled) return
        setProviders(result.providers)

        // 只有一个 provider 时自动跳转（SSO 免登：OAuth 服务器有 session 则直接回跳）
        if (result.providers.length === 1) {
          const provider = result.providers[0]
          const authorizeUrl = resolveAuthorizeUrl(provider)
          const next = getRequestedNextTarget()
          if (next) {
            authorizeUrl.searchParams.set("next", next)
          }
          window.location.href = authorizeUrl.toString()
        }
      })
      .catch((fetchError: Error) => {
        if (cancelled) return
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
  }, [])

  const handleOAuthLogin = useCallback((provider: { name: string; authorize_url: string }) => {
    const authorizeUrl = resolveAuthorizeUrl(provider)
    const next = getRequestedNextTarget()
    if (next) {
      authorizeUrl.searchParams.set("next", next)
    }
    window.location.href = authorizeUrl.toString()
  }, [])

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
                  disabled={loading || providersLoading}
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
      </div>
    </div>
  )
}
