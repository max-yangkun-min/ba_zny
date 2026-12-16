import { isDesktopClient, startDesktopLogin, cancelDesktopLogin } from "@/agent/lib/desktop-bridge"
import { authApi, useAuthStore } from "@/agent"
import { isEmbeddedAuthFrame } from "@/lib/embed-auth-wait"
import { Button } from "@blade-hq/ui/composites/button"
import { Zap } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"

const OAUTH_PROVIDER_LABELS: Record<string, string> = {
  casdoor: "统一登录",
}

function getProviderLabel(provider: string) {
  return OAUTH_PROVIDER_LABELS[provider] ?? `${provider} 登录`
}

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
  const mountedRef = useRef(false)
  const desktopPending = useRef(false)
  const [desktopWaiting, setDesktopWaiting] = useState(false)
  const [loginError, setLoginError] = useState("")
  const beginDesktopLogin = useCallback(async () => {
    if (desktopPending.current) return
    desktopPending.current = true
    setDesktopWaiting(true)
    setLoginError("")
    try { await startDesktopLogin() }
    catch (error) { if (mountedRef.current) setLoginError(error instanceof Error ? error.message : "登录未完成，请重试") }
    finally { desktopPending.current = false; if (mountedRef.current) setDesktopWaiting(false) }
  }, [])

  const loadProviders = useCallback(async () => {
    setProvidersLoading(true)
    setProvidersError(null)
    try {
      const result = await authApi.getProviders()
      if (!mountedRef.current) return
      setProviders(result.providers)

      if (result.providers.length === 1
        && new URLSearchParams(window.location.search).get("logged_out") !== "1"
        && !isEmbeddedAuthFrame()) {
        if (isDesktopClient()) { void beginDesktopLogin(); return }
        const provider = result.providers[0]
        const authorizeUrl = resolveAuthorizeUrl(provider)
        const next = getRequestedNextTarget()
        if (next) {
          authorizeUrl.searchParams.set("next", next)
        }
        window.location.href = authorizeUrl.toString()
      }
    } catch (fetchError) {
      if (!mountedRef.current) return
      setProviders([])
      setProvidersError(fetchError instanceof Error && fetchError.message
        ? `无法连接登录服务：${fetchError.message}`
        : "无法连接登录服务，请检查网络后重试")
    } finally {
      if (mountedRef.current) setProvidersLoading(false)
    }
  }, [beginDesktopLogin])

  useEffect(() => {
    mountedRef.current = true
    void loadProviders()
    return () => {
      mountedRef.current = false
      queueMicrotask(() => { if (!mountedRef.current && isDesktopClient()) void cancelDesktopLogin() })
    }
  }, [loadProviders])

  const handleOAuthLogin = useCallback((provider: { name: string; authorize_url: string }) => {
    if (isDesktopClient()) { void beginDesktopLogin(); return }
    const authorizeUrl = resolveAuthorizeUrl(provider)
    const next = getRequestedNextTarget()
    if (next) {
      authorizeUrl.searchParams.set("next", next)
    }
    window.location.href = authorizeUrl.toString()
  }, [beginDesktopLogin])

  return (
    <div className="flex min-h-screen items-center justify-center bg-background">
      <div className="w-full max-w-sm space-y-6 rounded-2xl border border-border bg-card p-8">
        <div className="flex flex-col items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary">
            <Zap size={18} className="text-primary-foreground" fill="currentColor" />
          </div>
          <h1 className="text-xl font-semibold text-foreground">登录 Blade</h1>
        </div>
        <div className="flex flex-col gap-4">
          {providers.length > 0 && (
            <div className="flex flex-col gap-3">
              {providers.map((provider) => (
                <Button
                  key={provider.name}
                  type="button"
                  onClick={() => handleOAuthLogin(provider)}
                  disabled={loading || providersLoading || desktopWaiting}
                  className="rounded-lg border border-border bg-card px-3 py-2.5 text-sm font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {desktopWaiting ? "请在浏览器中完成登录…" : getProviderLabel(provider.name)}
                </Button>
              ))}
            </div>
          )}

          {desktopWaiting && <Button type="button" onClick={() => void cancelDesktopLogin()}>取消登录</Button>}
          {loginError && <p role="alert" className="text-sm text-destructive">{loginError}</p>}
          {providersError && (
            <div className="space-y-3 rounded-lg bg-destructive/10 px-3 py-3 text-sm text-destructive">
              <p>{providersError}</p>
              <Button
                type="button"
                onClick={() => void loadProviders()}
                disabled={providersLoading}
                className="w-full border border-destructive/30 bg-transparent text-destructive hover:bg-destructive/10"
              >
                {providersLoading ? "正在重试…" : "重新尝试"}
              </Button>
            </div>
          )}

          {!providersLoading && providers.length === 0 && (
            <p className="rounded-lg border border-border px-3 py-2 text-sm text-muted-foreground">
              当前服务器未启用可用的登录方式
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
