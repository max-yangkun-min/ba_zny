import type { SessionInfo, Solution } from "@/agent"
import * as AgentKitReact from "@/agent"
import { getAuthedUrl, upsertKnownSession, useSessionStore } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { queryKeys } from "@/lib/query-keys"
import type { ComponentType, ReactNode } from "react"
import * as React from "react"
import * as ReactJsxRuntime from "react/jsx-runtime"

type DynamicSolutionLayoutProps = {
  session: SessionInfo
  sessionId: string
  solution: Solution
  manifestUrl?: string
}

type LayoutBuildManifest = {
  solution_id: string
  build_id: string
  entry_url: string
  export_name: string
  css_urls?: string[]
  cached?: boolean
  built_at?: number
}

type BuildLogEntry = {
  level: string
  message: string
}

type SolutionLayoutComponent = ComponentType<DynamicSolutionLayoutProps>

declare global {
   
  var __BLADE_LAYOUT_SHARED__: {
    React: typeof React
    ReactJsxRuntime: typeof ReactJsxRuntime
    AgentKitReact: typeof AgentKitReact
  } | undefined
}

export function DynamicSolutionLayout({ session, sessionId, solution, manifestUrl }: DynamicSolutionLayoutProps) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const setActiveSession = useSessionStore((state) => state.setActiveSession)
  const buildStreamUrl = React.useMemo(
    () => resolveBuildStreamUrl(solution.id, manifestUrl),
    [manifestUrl, solution.id],
  )
  const buildState = useLayoutBuildStream(buildStreamUrl)

  React.useEffect(() => {
    upsertKnownSession(session)
    if (activeSessionId !== sessionId) {
      setActiveSession(sessionId)
    }
  }, [activeSessionId, session, sessionId, setActiveSession])

  if (activeSessionId !== sessionId) {
    return <RouteLoading label="加载会话中..." />
  }

  if (buildState.status === "building") {
    return <LayoutBuildProgress logs={buildState.logs} />
  }

  if (buildState.status === "error") {
    return (
      <DynamicLayoutError
        title="业务界面编译失败"
        detail={buildState.error}
        logs={buildState.logs}
      />
    )
  }

  if (!buildState.manifest) {
    return (
      <DynamicLayoutError
        title="业务界面加载失败"
        detail="业务界面构建完成，但没有返回可加载的界面清单。"
        logs={buildState.logs}
      />
    )
  }

  return (
    <DynamicLayoutBoundary buildId={buildState.manifest.build_id}>
      <DynamicLayoutModule
        manifest={buildState.manifest}
        session={session}
        sessionId={sessionId}
        solution={solution}
      />
    </DynamicLayoutBoundary>
  )
}

function resolveBuildStreamUrl(solutionId: string, manifestUrl?: string): string {
  const base = manifestUrl ?? `/api/solutions/${encodeURIComponent(solutionId)}/layout/manifest`
  const url = new URL(base, window.location.origin)
  if (url.pathname.endsWith("/manifest")) {
    url.pathname = `${url.pathname.slice(0, -"/manifest".length)}/build-stream`
  }
  url.searchParams.set("force", "false")
  return `${url.pathname}${url.search}`
}

function useLayoutBuildStream(url: string): {
  status: "building" | "ready" | "error"
  error?: string
  logs: BuildLogEntry[]
  manifest?: LayoutBuildManifest
} {
  const [logs, setLogs] = React.useState<BuildLogEntry[]>([])
  const [status, setStatus] = React.useState<"building" | "ready" | "error">("building")
  const [error, setError] = React.useState<string | undefined>(undefined)
  const [manifest, setManifest] = React.useState<LayoutBuildManifest | undefined>(undefined)

  React.useEffect(() => {
    let closed = false
    setLogs([])
    setStatus("building")
    setError(undefined)
    setManifest(undefined)
    const source = new EventSource(getAuthedUrl(url), { withCredentials: true })

    source.addEventListener("log", (event) => {
      if (closed) return
      const payload = parseSsePayload(event)
      const message = typeof payload.message === "string" ? payload.message : ""
      if (!message) return
      setLogs((items) => [
        ...items.slice(-119),
        {
          level: typeof payload.level === "string" ? payload.level : "info",
          message,
        },
      ])
    })
    source.addEventListener("manifest", (event) => {
      if (closed) return
      setManifest(parseLayoutBuildManifest(parseSsePayload(event)))
      setStatus("ready")
      source.close()
    })
    source.addEventListener("build_error", (event) => {
      if (closed) return
      const payload = parseSsePayload(event)
      setError(typeof payload.message === "string" ? payload.message : "业务界面编译失败")
      setStatus("error")
      source.close()
    })
    source.onerror = () => {
      if (closed) return
      setError("业务界面编译连接中断")
      setStatus("error")
      source.close()
    }

    return () => {
      closed = true
      source.close()
    }
  }, [url])

  return { status, error, logs, manifest }
}

function parseSsePayload(event: Event): Record<string, unknown> {
  const message = event as MessageEvent<string>
  try {
    const parsed = JSON.parse(message.data)
    return typeof parsed === "object" && parsed !== null ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

function parseLayoutBuildManifest(payload: Record<string, unknown>): LayoutBuildManifest | undefined {
  if (
    typeof payload.solution_id !== "string" ||
    typeof payload.build_id !== "string" ||
    typeof payload.entry_url !== "string" ||
    typeof payload.export_name !== "string"
  ) {
    return undefined
  }
  return {
    solution_id: payload.solution_id,
    build_id: payload.build_id,
    entry_url: payload.entry_url,
    export_name: payload.export_name,
    css_urls: Array.isArray(payload.css_urls)
      ? payload.css_urls.filter((item): item is string => typeof item === "string")
      : undefined,
    cached: typeof payload.cached === "boolean" ? payload.cached : undefined,
    built_at: typeof payload.built_at === "number" ? payload.built_at : undefined,
  }
}

function DynamicLayoutModule({
  manifest,
  session,
  sessionId,
  solution,
}: DynamicSolutionLayoutProps & { manifest: LayoutBuildManifest }) {
  useSharedLayoutRuntime()
  useLayoutCss(manifest.css_urls ?? [])

  const authedEntryUrl = React.useMemo(() => getAuthedUrl(manifest.entry_url), [manifest.entry_url])
  const moduleQuery = useQuery({
    queryKey: queryKeys.solutionApps.layoutModule(manifest.solution_id, manifest.build_id, manifest.entry_url),
    queryFn: async () => {
      const mod = await import(/* @vite-ignore */ authedEntryUrl)
      const component = mod[manifest.export_name] as SolutionLayoutComponent | undefined
      if (!component) {
        throw new Error(`Layout export not found: ${manifest.export_name}`)
      }
      return component
    },
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  })

  if (moduleQuery.isLoading) {
    return <RouteLoading label="加载业务界面中..." />
  }

  if (moduleQuery.isError || !moduleQuery.data) {
    return <DynamicLayoutError title="业务界面加载失败" detail={readErrorMessage(moduleQuery.error)} />
  }

  const Layout = moduleQuery.data
  return <Layout session={session} sessionId={sessionId} solution={solution} />
}

function useSharedLayoutRuntime() {
  globalThis.__BLADE_LAYOUT_SHARED__ = {
    React,
    ReactJsxRuntime,
    AgentKitReact,
  }
}

function useLayoutCss(cssUrls: string[]) {
  React.useEffect(() => {
    const links = cssUrls.map((url) => {
      const link = document.createElement("link")
      link.rel = "stylesheet"
      link.href = getAuthedUrl(url)
      link.dataset.bladeSolutionLayoutCss = "true"
      document.head.appendChild(link)
      return link
    })
    return () => {
      for (const link of links) {
        link.remove()
      }
    }
  }, [cssUrls])
}

class DynamicLayoutBoundary extends React.Component<
  { buildId: string; children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidUpdate(prevProps: { buildId: string }) {
    if (prevProps.buildId !== this.props.buildId && this.state.error) {
      this.setState({ error: null })
    }
  }

  render() {
    if (this.state.error) {
      return <DynamicLayoutError title="业务界面运行失败" detail={this.state.error.message} />
    }
    return this.props.children
  }
}

function RouteLoading({ label }: { label: string }) {
  return (
    <div className="flex min-h-screen items-center justify-center text-sm text-muted-foreground">
      <p>{label}</p>
    </div>
  )
}

function LayoutBuildProgress({
  logs,
  label = "编译业务界面中...",
}: {
  logs: BuildLogEntry[]
  label?: string
}) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-6">
      <BuildLogDialog title={label} logs={logs} />
    </div>
  )
}

function BuildLogDialog({ title, logs }: { title: string; logs: BuildLogEntry[] }) {
  return (
    <div className="w-full max-w-2xl rounded-lg border border-border bg-card shadow-xl">
      <div className="border-b border-border px-4 py-3">
        <p className="text-sm font-medium text-foreground">{title}</p>
        <p className="mt-1 text-xs text-muted-foreground">正在准备专属业务界面</p>
      </div>
      <div className="max-h-72 overflow-auto bg-black px-4 py-3 font-mono text-[11px] leading-5 text-zinc-200">
        {logs.length === 0 ? (
          <p className="text-zinc-500">等待构建日志...</p>
        ) : (
          logs.map((item, index) => (
            <p key={`${index}-${item.message}`} className={item.level === "error" ? "text-red-300" : ""}>
              {item.message}
            </p>
          ))
        )}
      </div>
    </div>
  )
}

function DynamicLayoutError({
  title,
  detail,
  logs,
}: {
  title: string
  detail?: string
  logs?: BuildLogEntry[]
}) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-6 text-center">
      <div className="max-w-lg rounded-lg border border-border bg-card p-6">
        <p className="text-sm font-medium text-foreground">{title}</p>
        {detail && (
          <p className="mt-2 whitespace-pre-wrap text-xs leading-5 text-muted-foreground">
            {detail}
          </p>
        )}
        {logs && logs.length > 0 ? (
          <div className="mt-4 max-h-52 overflow-auto rounded bg-black p-3 text-left font-mono text-[11px] leading-5 text-zinc-200">
            {logs.slice(-40).map((item, index) => (
              <p key={`${index}-${item.message}`}>{item.message}</p>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  )
}

function readErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }
  return error ? String(error) : "未知错误"
}
