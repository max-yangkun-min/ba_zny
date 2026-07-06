import type { SessionInfo, Solution } from "@blade-hq/agent-kit/react"
import { useSessionStore } from "@blade-hq/agent-kit/react"
import { ExternalLink, MonitorOff, RefreshCw } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import {
  Panel,
  PanelGroup,
  PanelResizeHandle,
} from "react-resizable-panels"
import { CenterPanel } from "../components/layout/CenterPanel"
import { GlobalHeader } from "../components/layout/GlobalHeader"
import { IframePreview } from "../components/preview/IframePreview"

type ChatPreviewLayoutProps = {
  session: SessionInfo
  sessionId: string
  solution: Solution
}

type PreviewConfig = {
  title: string
  url: string
}

export function ChatPreviewLayout({ session, sessionId, solution }: ChatPreviewLayoutProps) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const fetchAllSessions = useSessionStore((state) => state.fetchAllSessions)
  const setActiveSession = useSessionStore((state) => state.setActiveSession)
  const upsertSession = useSessionStore((state) => state.upsertSession)
  const preview = useMemo(() => resolvePreviewConfig(solution), [solution])

  useEffect(() => {
    upsertSession(session)
    if (activeSessionId !== sessionId) {
      setActiveSession(sessionId)
    }
  }, [activeSessionId, session, sessionId, setActiveSession, upsertSession])

  useEffect(() => {
    void fetchAllSessions().catch(() => {})
  }, [fetchAllSessions])

  if (activeSessionId !== sessionId) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
        <p>加载会话中...</p>
      </div>
    )
  }

  return (
    <div className="flex h-screen flex-col bg-[hsl(var(--background))]">
      <GlobalHeader />
      <div className="min-h-0 flex-1">
        <PanelGroup direction="horizontal" className="h-full">
          <Panel defaultSize={42} minSize={30}>
            <CenterPanel />
          </Panel>
          <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring)/0.6)]" />
          <Panel defaultSize={58} minSize={32}>
            <PreviewPane preview={preview} />
          </Panel>
        </PanelGroup>
      </div>
    </div>
  )
}

function PreviewPane({ preview }: { preview: PreviewConfig | null }) {
  const [refreshKey, setRefreshKey] = useState(0)

  if (!preview) {
    return <PreviewEmptyState />
  }

  return (
    <div className="flex h-full min-w-0 flex-col bg-[hsl(var(--background))]">
      <div className="flex min-h-11 items-center gap-2 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-[hsl(var(--foreground))]">{preview.title}</p>
        </div>
        <button
          type="button"
          onClick={() => setRefreshKey((value) => value + 1)}
          title="刷新"
          className="shrink-0 rounded-md p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
        >
          <RefreshCw size={15} />
        </button>
        <a
          href={preview.url}
          target="_blank"
          rel="noopener noreferrer"
          title="在新标签页打开"
          className="shrink-0 rounded-md p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
        >
          <ExternalLink size={15} />
        </a>
      </div>
      <div className="min-h-0 flex-1">
        <IframePreview key={refreshKey} url={preview.url} />
      </div>
    </div>
  )
}

function PreviewEmptyState() {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="flex h-11 w-11 items-center justify-center rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--muted-foreground))]">
        <MonitorOff size={18} />
      </div>
      <div>
        <p className="text-sm font-medium text-[hsl(var(--foreground))]">暂无预览页面</p>
        <p className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
          当前 Solution 未配置预览地址
        </p>
      </div>
    </div>
  )
}

function resolvePreviewConfig(solution: Solution): PreviewConfig | null {
  const url = normalizeUrl(solution.preview?.url ?? null)
  if (!url) return null

  return {
    title: firstString(solution.preview?.title) ?? "预览",
    url,
  }
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim()
    }
  }
  return null
}

function normalizeUrl(url: string | null): string | null {
  if (!url) return null
  if (url.startsWith("/") || url.startsWith("http://") || url.startsWith("https://")) {
    return url
  }
  return null
}
