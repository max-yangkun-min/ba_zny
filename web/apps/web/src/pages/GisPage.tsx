import {
  fetchSessionDetail,
  findCachedSession,
  registerCreatedSession,
  sessionsApi,
  useSessionStore,
} from "@/agent"
import { Loader2, MapPinned, Plus } from "lucide-react"
import { useEffect, useState } from "react"
import { Redirect, useLocation, useRoute } from "wouter"
import { GisShell } from "../components/gis/GisShell"

type GisRouteBridgeProps = {
  sessionId: string
}

type RouteState = "loading" | "ready" | "missing"

/** 新建一个 GIS 会话并切过去（替代旧 session-store.createSession）。 */
async function createGisSession(intent: string): Promise<string> {
  const { session_id } = await sessionsApi.createSession(intent)
  const now = new Date().toISOString()
  registerCreatedSession({
    id: session_id,
    intent,
    status: "created" as const,
    created_at: now,
    updated_at: now,
  })
  useSessionStore.getState().setActiveSession(session_id)
  return session_id
}

export function GisSessionRoute() {
  const [matched, params] = useRoute("/gis/:sessionId")
  const sessionId = matched ? params?.sessionId : null

  if (!sessionId) {
    return <Redirect to="/chat" />
  }

  return <GisRouteBridge sessionId={sessionId} />
}

export function GisLandingRoute() {
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [, navigate] = useLocation()

  const handleCreateSession = async () => {
    setCreating(true)
    setError(null)
    try {
      const createdSessionId = await createGisSession("GIS 工作台")
      navigate(`/gis/${createdSessionId}`)
    } catch (err) {
      setError((err as Error)?.message || "创建会话失败")
    } finally {
      setCreating(false)
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-[hsl(var(--background))] px-6 text-[hsl(var(--foreground))]">
      <div className="w-full max-w-md rounded-3xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-8 text-center">
        <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]">
          <MapPinned size={24} />
        </div>
        <h1 className="text-lg font-semibold">GIS 工作台</h1>
        <p className="mt-3 text-sm leading-6 text-[hsl(var(--muted-foreground))]">
          新建一个会话，在地图上协同处理空间数据。
        </p>
        <button
          type="button"
          onClick={handleCreateSession}
          disabled={creating}
          className="mt-6 inline-flex items-center gap-2 rounded-xl bg-[hsl(var(--primary))] px-4 py-2.5 text-sm font-medium text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90 disabled:opacity-60"
        >
          {creating ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}
          新建 GIS 会话
        </button>
        {error ? (
          <p className="mt-4 text-xs text-[hsl(var(--destructive))]">{error}</p>
        ) : null}
      </div>
    </div>
  )
}

function GisRouteBridge({ sessionId }: GisRouteBridgeProps) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const [routeState, setRouteState] = useState<RouteState>("loading")
  const [creating, setCreating] = useState(false)
  const [, navigate] = useLocation()

  useEffect(() => {
    let cancelled = false
    setRouteState("loading")

    const syncSession = async () => {
      const sessionStore = useSessionStore.getState()

      if (sessionStore.activeSessionId === sessionId) {
        if (!cancelled) {
          setRouteState("ready")
        }
        return
      }

      // 已加载的列表页或详情里有这个会话就直接用；否则读一次详情（不再拉全量会话列表）。
      let hasSession = findCachedSession(sessionId) !== undefined

      if (!hasSession) {
        try {
          const session = await fetchSessionDetail(sessionId)
          if (!cancelled) {
            // 服务端读到的既有会话：不是新建，历史要正常加载并显示加载态
            registerCreatedSession(session, undefined, { fresh: false })
            hasSession = true
          }
        } catch {
          if (!cancelled) {
            setRouteState("missing")
          }
          return
        }
      }

      if (!hasSession || cancelled) {
        if (!cancelled) {
          setRouteState("missing")
        }
        return
      }

      try {
        if (cancelled) {
          return
        }
        useSessionStore.getState().setActiveSession(sessionId)
      } catch {
        if (!cancelled) {
          setRouteState("missing")
        }
        return
      }

      if (!cancelled) {
        setRouteState("ready")
      }
    }

    void syncSession()

    return () => {
      cancelled = true
    }
  }, [sessionId])

  const handleCreateSession = async () => {
    setCreating(true)
    try {
      const createdSessionId = await createGisSession("GIS 工作台")
      navigate(`/gis/${createdSessionId}`)
    } finally {
      setCreating(false)
    }
  }

  if (routeState === "missing") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[hsl(var(--background))] px-6 text-[hsl(var(--foreground))]">
        <div className="w-full max-w-md rounded-3xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-8 text-center">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]">
            <MapPinned size={24} />
          </div>
          <h1 className="text-lg font-semibold">会话不存在</h1>
          <p className="mt-3 text-sm leading-6 text-[hsl(var(--muted-foreground))]">
            这个 GIS 会话可能已被删除，或你当前没有访问权限。
          </p>
          <button
            type="button"
            onClick={handleCreateSession}
            disabled={creating}
            className="mt-6 inline-flex items-center gap-2 rounded-xl bg-[hsl(var(--primary))] px-4 py-2.5 text-sm font-medium text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90 disabled:opacity-60"
          >
            {creating ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}
            创建新 GIS 会话
          </button>
        </div>
      </div>
    )
  }

  if (routeState !== "ready" || sessionId !== activeSessionId) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[hsl(var(--background))] text-sm text-[hsl(var(--muted-foreground))]">
        <div className="inline-flex items-center gap-2">
          <Loader2 size={16} className="animate-spin" />
          加载会话中...
        </div>
      </div>
    )
  }

  return (
    <div className="h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <GisShell sessionId={sessionId} />
    </div>
  )
}
