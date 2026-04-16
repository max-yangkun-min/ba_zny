import { useConfigStore } from "@/stores/config-store"
import { authApi, getBaseUrl, useAuthStore } from "@agent/core"
import { Settings, Zap } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"

const OAUTH_PROVIDER_LABELS: Record<string, string> = {
  casdoor: "统一登录",
}
const SKIP_AUTO_OAUTH_ONCE_KEY = "blade-skip-auto-oauth-once"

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
  currentUrl.searchParams.delete("manual_login")
  const relativeTarget = `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`
  if (relativeTarget === "/") {
    return null
  }
  return currentUrl.toString()
}

export function LoginPage() {
  const [username, setUsername] = useState("")
  const [password, setPassword] = useState("")
  const [isRegister, setIsRegister] = useState(false)
  const [showServerConfig, setShowServerConfig] = useState(false)
  const [providers, setProviders] = useState<string[]>([])
  const [passwordEnabled, setPasswordEnabled] = useState(true)
  const [oauthAuthorizeBaseUrl, setOauthAuthorizeBaseUrl] = useState("")
  const [providersLoading, setProvidersLoading] = useState(true)
  const [providersError, setProvidersError] = useState<string | null>(null)
  const autoOAuthStarted = useRef(false)
  const autoOAuthTimer = useRef<number | null>(null)
  const configBackendUrl = useConfigStore((s) => s.backendUrl)
  const configInitialized = useConfigStore((s) => s.initialized)
  const [backendUrl, setBackendUrl] = useState(configBackendUrl)
  const { login, register, loading, error } = useAuthStore()

  // Sync input when config store finishes loading (e.g. from WebDAV)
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
        setPasswordEnabled(result.password_enabled)
        setOauthAuthorizeBaseUrl(result.authorize_base_url)
      })
      .catch((fetchError: Error) => {
        if (cancelled || useConfigStore.getState().backendUrl.trim() !== requestBackendUrl) {
          return
        }
        setProviders([])
        setPasswordEnabled(true)
        setOauthAuthorizeBaseUrl("")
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
  const showPasswordForm = passwordEnabled
  const showOauthDivider = showPasswordForm && providers.length > 0

  const handleOAuthLogin = useCallback((provider: string) => {
    const resolvedBackendUrl =
      oauthAuthorizeBaseUrl.trim().replace(/\/$/, "") ||
      configBackendUrl.trim().replace(/\/$/, "") ||
      getBaseUrl().trim().replace(/\/$/, "") ||
      window.location.origin
    const authorizeUrl = new URL(
      `${resolvedBackendUrl}/api/auth/oauth/${provider}/authorize`,
      window.location.origin,
    )
    const callbackUrl = new URL(`${window.location.origin}/auth/callback/${provider}`)
    const next = getRequestedNextTarget(resolvedBackendUrl)
    if (next) {
      callbackUrl.searchParams.set("next", next)
    }
    const authorizeOrigin = new URL(resolvedBackendUrl, window.location.origin).origin
    if (authorizeOrigin !== window.location.origin) {
      callbackUrl.searchParams.set("authorize_origin", authorizeOrigin)
    }
    authorizeUrl.searchParams.set(
      "redirect_uri",
      callbackUrl.toString(),
    )
    window.location.href = authorizeUrl.toString()
  }, [configBackendUrl, oauthAuthorizeBaseUrl])

  useEffect(() => {
    if (!configInitialized || providersLoading || loading || autoOAuthStarted.current) {
      return
    }
    if (new URLSearchParams(window.location.search).get("manual_login") === "1") {
      return
    }
    if (window.sessionStorage.getItem(SKIP_AUTO_OAUTH_ONCE_KEY) === "1") {
      window.sessionStorage.removeItem(SKIP_AUTO_OAUTH_ONCE_KEY)
      return
    }
    if (providersError || providers.length !== 1 || providers[0] !== "casdoor") {
      return
    }

    autoOAuthStarted.current = true
    autoOAuthTimer.current = window.setTimeout(() => {
      handleOAuthLogin("casdoor")
    }, 600)

    return () => {
      if (autoOAuthTimer.current !== null) {
        window.clearTimeout(autoOAuthTimer.current)
        autoOAuthTimer.current = null
      }
    }
  }, [configInitialized, providersLoading, loading, providersError, providers, handleOAuthLogin])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const submitAuth = isRegister ? register : login
    const redirectTarget = getRequestedNextTarget(
      configBackendUrl.trim().replace(/\/$/, "") || getBaseUrl().trim().replace(/\/$/, ""),
    )

    try {
      await submitAuth(username, password)
      if (redirectTarget) {
        window.location.href = redirectTarget
      }
    } catch {
      // Error state is already managed by the auth store.
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-[hsl(var(--background))]">
      <div className="w-full max-w-sm space-y-6 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-8">
        <div className="flex flex-col items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[hsl(var(--primary))]">
            <Zap size={18} className="text-[hsl(var(--primary-foreground))]" fill="currentColor" />
          </div>
          <h1 className="text-xl font-semibold text-[hsl(var(--foreground))]">
            {showPasswordForm && isRegister ? "创建账号" : "登录 Blade"}
          </h1>
        </div>
        <div className="flex flex-col gap-4">
          {showPasswordForm && (
            <form onSubmit={handleSubmit} className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="username"
                  className="text-xs font-medium text-[hsl(var(--muted-foreground))]"
                >
                  用户名
                </label>
                <input
                  id="username"
                  type="text"
                  placeholder="输入用户名"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--input))] px-3 py-2.5 text-sm text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] focus:border-[hsl(var(--ring))] focus:outline-none"
                  required
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="password"
                  className="text-xs font-medium text-[hsl(var(--muted-foreground))]"
                >
                  密码
                </label>
                <input
                  id="password"
                  type="password"
                  placeholder="输入密码"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--input))] px-3 py-2.5 text-sm text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] focus:border-[hsl(var(--ring))] focus:outline-none"
                  required
                />
              </div>
              {error && (
                <p className="rounded-lg bg-[hsl(var(--destructive)/0.1)] px-3 py-2 text-sm text-[hsl(var(--destructive))]">
                  {error}
                </p>
              )}
              <button
                type="submit"
                disabled={loading}
                className="rounded-lg bg-[hsl(var(--primary))] px-3 py-2.5 text-sm font-medium text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {loading ? "处理中..." : isRegister ? "注册" : "登录"}
              </button>
              <button
                type="button"
                onClick={() => setIsRegister(!isRegister)}
                className="text-sm text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
              >
                {isRegister ? "已有账号？去登录" : "没有账号？去注册"}
              </button>
            </form>
          )}

          {showOauthDivider && (
            <div className="text-center text-xs text-[hsl(var(--muted-foreground))]">
              ─── 或 ───
            </div>
          )}

          {providers.length > 0 && (
            <div className="flex flex-col gap-3">
              {showPasswordForm && providers.length === 1 && providers[0] === "casdoor" && (
                <button
                  type="button"
                  onClick={() => {
                    const url = new URL(window.location.href)
                    url.searchParams.set("manual_login", "1")
                    window.location.href = url.toString()
                  }}
                  className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2.5 text-sm text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                >
                  改用账号密码
                </button>
              )}
              {providers.map((provider) => (
                <button
                  key={provider}
                  type="button"
                  onClick={() => handleOAuthLogin(provider)}
                  disabled={loading || providersLoading || !configInitialized}
                  className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2.5 text-sm font-medium text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {getProviderLabel(provider)}
                </button>
              ))}
            </div>
          )}

          {providersError && (
            <p className="rounded-lg bg-[hsl(var(--destructive)/0.1)] px-3 py-2 text-sm text-[hsl(var(--destructive))]">
              {providersError}
            </p>
          )}

          {!showPasswordForm && !providersLoading && providers.length === 0 && (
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
