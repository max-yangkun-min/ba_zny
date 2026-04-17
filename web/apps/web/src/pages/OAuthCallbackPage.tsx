import { useAuthStore } from "@agent/core"
import { Zap } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { useRoute } from "wouter"

const OAUTH_PROVIDER_NAMES: Record<string, string> = {
  casdoor: "统一登录",
}

function getProviderName(provider: string) {
  return OAUTH_PROVIDER_NAMES[provider] ?? provider
}

function getPostOAuthRedirect(searchParams: URLSearchParams) {
  const next = searchParams.get("next")?.trim()
  const authorizeOrigin = searchParams.get("authorize_origin")?.trim()
  if (!next) {
    return "/"
  }

  const allowedOrigins = new Set([window.location.origin])
  let baseOrigin = window.location.origin

  if (authorizeOrigin) {
    try {
      const normalizedOrigin = new URL(authorizeOrigin).origin
      allowedOrigins.add(normalizedOrigin)
      baseOrigin = normalizedOrigin
    } catch {
      // Ignore invalid origin hint and fall back to current origin.
    }
  }

  try {
    const target = new URL(next, baseOrigin)
    if (!["http:", "https:"].includes(target.protocol)) {
      return "/"
    }
    if (!allowedOrigins.has(target.origin)) {
      return "/"
    }
    if (target.origin === window.location.origin) {
      return `${target.pathname}${target.search}${target.hash}`
    }
    return target.toString()
  } catch {
    return "/"
  }
}

export function OAuthCallbackPage() {
  const [, params] = useRoute<{ provider: string }>("/auth/callback/:provider")
  const [error, setError] = useState<string | null>(null)
  const [traceId, setTraceId] = useState<string | null>(null)
  const hasStarted = useRef(false)
  const provider = params?.provider ?? "oauth"
  const providerName = getProviderName(provider)

  useEffect(() => {
    if (hasStarted.current) {
      return
    }
    hasStarted.current = true

    const searchParams = new URLSearchParams(window.location.search)
    const token = searchParams.get("token")
    const callbackError = searchParams.get("error")
    const callbackTraceId = searchParams.get("trace_id")
    const redirectTarget = getPostOAuthRedirect(searchParams)
    const clearSearch = () => {
      window.history.replaceState({}, document.title, window.location.pathname)
    }

    const allQueryEntries = Array.from(searchParams.entries()).map(([k, v]) =>
      k === "token" ? [k, `<redacted len=${v.length}>`] : [k, v],
    )
    console.info("[oauth-callback] received", {
      provider,
      hasToken: Boolean(token),
      hasError: Boolean(callbackError),
      traceId: callbackTraceId,
      query: allQueryEntries,
    })

    if (callbackError) {
      console.error("[oauth-callback] backend returned error", {
        provider,
        error: callbackError,
        traceId: callbackTraceId,
      })
      clearSearch()
      setTraceId(callbackTraceId)
      setError(callbackError)
      return
    }

    if (!token) {
      console.error("[oauth-callback] no token and no error in callback query", {
        provider,
        query: allQueryEntries,
      })
      setError("缺少授权结果，请重新登录")
      return
    }

    void (async () => {
      try {
        await useAuthStore.getState().setToken(token)
        clearSearch()
        window.location.href = redirectTarget
      } catch (tokenError) {
        console.error("[oauth-callback] setToken failed", {
          provider,
          error: tokenError,
        })
        clearSearch()
        setError((tokenError as Error).message)
      }
    })()
  }, [provider])

  return (
    <div className="flex min-h-screen items-center justify-center bg-[hsl(var(--background))]">
      <div className="w-full max-w-sm space-y-6 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-8">
        <div className="flex flex-col items-center gap-3 text-center">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[hsl(var(--primary))]">
            <Zap size={18} className="text-[hsl(var(--primary-foreground))]" fill="currentColor" />
          </div>
          <h1 className="text-xl font-semibold text-[hsl(var(--foreground))]">
            {error ? `${providerName}登录失败` : `正在完成${providerName}登录`}
          </h1>
          <p className="text-sm text-[hsl(var(--muted-foreground))]">
            {error ? error : "请稍候，正在同步账号信息..."}
          </p>
          {error && traceId ? (
            <p className="select-all font-mono text-xs text-[hsl(var(--muted-foreground))]">
              追踪号: {traceId}
            </p>
          ) : null}
        </div>

        {error ? (
          <a
            href="/"
            className="flex w-full items-center justify-center rounded-lg bg-[hsl(var(--primary))] px-3 py-2.5 text-sm font-medium text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90"
          >
            返回登录
          </a>
        ) : (
          <div className="flex items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
            处理中...
          </div>
        )}
      </div>
    </div>
  )
}
