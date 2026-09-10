import { apiFetch, getSocket, sessionsApi, useSessionStore } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { Redirect, useLocation, useParams } from "wouter"
import { AppDevDraftLayout } from "./AppDevDraftLayout"
import { SolutionRuntimeLayout } from "./SolutionRuntimeLayout"
import {
  appDevBoardProjectQueryKey,
  fetchAppDevBoardProject,
} from "@/components/layout/app-dev-board-project"
import { solutionIdFromRoute } from "@/lib/solution-route"
import { markHopNavigation } from "@/lib/site-visits"

type FileSourceSolutionInfo = {
  solution_id?: string
  solution_name?: string
  solution_version?: string
  description?: string
  layout_type?: string
  preview?: {
    url?: string | null
    title?: string | null
  } | null
  layout?: {
    available?: boolean
    source_dir?: string
    entry?: string
    export?: string
  } | null
}

export function SolutionShell() {
  const params = useParams<{ solutionId: string; sessionId: string }>()
  const sessionId = params.sessionId ?? null
  const routeSolutionId = params.solutionId ? solutionIdFromRoute(params.solutionId) : null
  const searchParams = new URLSearchParams(window.location.search)
  const fileFromSessionId = searchParams.get("file_from")
  const previewVersion = searchParams.get("v") ?? "0"
  const embeddedPreview = searchParams.get("preview_embed") === "1"
  const { data: session, isError, isLoading } = useQuery({
    queryKey: ["session", sessionId, "solution-shell"],
    queryFn: () => sessionsApi.getSession(sessionId ?? ""),
    enabled: Boolean(sessionId),
  })
  const { data: fileSourceSolution, isLoading: isFileSourceLoading } = useQuery({
    queryKey: ["session", fileFromSessionId, "solution-info", "solution-shell"],
    queryFn: async () =>
      (await apiFetch(
        `/api/sessions/${encodeURIComponent(fileFromSessionId ?? "")}/solution-info`,
      )) as FileSourceSolutionInfo,
    enabled: Boolean(fileFromSessionId),
  })

  const runtimeSession = useMemo(() => {
    if (!session || !fileSourceSolution || !session.solution) return session
    const fileSourcePreview =
      typeof fileSourceSolution.preview?.url === "string" && fileSourceSolution.preview.url.trim()
        ? {
            url: fileSourceSolution.preview.url,
            title: fileSourceSolution.preview.title ?? null,
          }
        : undefined
    return {
      ...session,
      solution: {
        ...session.solution,
        id: fileSourceSolution.solution_id || session.solution.id,
        name: fileSourceSolution.solution_name || session.solution.name,
        version: fileSourceSolution.solution_version || session.solution.version,
        description: fileSourceSolution.description || session.solution.description,
        layout_type: fileSourceSolution.layout_type || session.solution.layout_type,
        preview: fileSourcePreview ?? session.solution.preview,
        layout: fileSourceSolution.layout ?? session.solution.layout,
      },
    }
  }, [fileSourceSolution, session])

  const layoutSourceSessionId = fileFromSessionId ?? sessionId
  const dynamicManifestUrl = runtimeSession?.solution?.layout?.available
    ? `/api/sessions/${encodeURIComponent(layoutSourceSessionId)}/solution-layout/manifest?v=${encodeURIComponent(previewVersion)}`
    : undefined

  useEffect(() => {
    if (runtimeSession) {
      useSessionStore.getState().upsertSession(runtimeSession)
    }
  }, [runtimeSession])

  if (!sessionId || !routeSolutionId) {
    return <Redirect to="/chat" />
  }

  if (isError) {
    return <Redirect to="/chat" />
  }

  if (isLoading || (fileFromSessionId && isFileSourceLoading) || !runtimeSession) {
    return <RouteLoading />
  }

  if (routeSolutionId === "app-dev") {
    return (
      <AppDevProjectRedirect
        sessionId={sessionId}
        fallback={<AppDevDraftLayout session={runtimeSession} sessionId={sessionId} />}
      />
    )
  }

  return (
    <SolutionRuntimeLayout
      session={runtimeSession}
      sessionId={sessionId}
      routeSolutionId={routeSolutionId}
      dynamicManifestUrl={dynamicManifestUrl}
      embeddedPreview={embeddedPreview}
    />
  )
}

function AppDevProjectRedirect({
  sessionId,
  fallback,
}: {
  sessionId: string
  fallback: ReactNode
}) {
  const projectQuery = useQuery({
    queryKey: appDevBoardProjectQueryKey(sessionId),
    queryFn: () => fetchAppDevBoardProject(sessionId),
    enabled: Boolean(sessionId),
    staleTime: 60_000,
    // 还没有项目时保持轮询：智能体把草稿保存成项目后，这个页面要自动切过去，
    // 而不是停在「尚未保存为长期项目」。
    refetchInterval: (query) => (query.state.data ? false : 15_000),
  })
  const { refetch: refetchProject } = projectQuery
  const showedDraft = useRef(false)
  const linkedProjectId = projectQuery.data?.id ?? null
  const [projectRouteReady, setProjectRouteReady] = useState(false)

  useEffect(() => {
    return getSocket().onSessionUpdated((event) => {
      if (event.session_id !== sessionId || event.project_id == null) return
      // The event can race the initial 404 request. Query deduplication would
      // otherwise let that stale response win; force a second read after the
      // in-flight request settles.
      void refetchProject().then(() => refetchProject())
    })
  }, [refetchProject, sessionId])

  useEffect(() => {
    if (!projectQuery.data) return
    let cancelled = false
    void import("../pages/AgentBoardProjectPage")
      .then(() => {
        if (!cancelled) setProjectRouteReady(true)
      })
      .catch(() => {
        // Let the normal route loader handle chunk failures (including stale
        // deployments) instead of keeping the draft page mounted forever.
        if (!cancelled) setProjectRouteReady(true)
      })
    return () => {
      cancelled = true
    }
  }, [projectQuery.data])

  useEffect(() => {
    if (linkedProjectId === null || !showedDraft.current) return
    showedDraft.current = false
  }, [linkedProjectId])

  if (projectQuery.isLoading) {
    return <RouteLoading />
  }

  // 只有后端明确回答「没有关联项目」(null) 才按草稿渲染；请求失败时不能猜，
  // 否则已经保存进项目的对话会被当成未保存草稿。
  if (projectQuery.isError) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 text-sm text-[hsl(var(--muted-foreground))]">
        <p>没能读取这个对话所属的项目</p>
        <button
          type="button"
          onClick={() => void projectQuery.refetch()}
          className="rounded-lg bg-[#2f6df6] px-3 py-1.5 text-xs font-semibold text-white"
        >
          重试
        </button>
      </div>
    )
  }

  if (!projectQuery.data || !projectRouteReady) {
    if (!projectQuery.data) showedDraft.current = true
    return fallback
  }

  return (
    <>
      <AppDevRewriteMarker />
      <Redirect to={`/p/${projectQuery.data.id}/chat/${sessionId}`} />
    </>
  )
}

/**
 * 把草稿会话的地址改写成它的项目会话地址时，声明这一跳是应用内部的改写：
 * 中间路径不计 PV，只计最终落地的项目会话页。
 *
 * 单独做成组件是为了时序：布局 effect 按树序执行，这个标记一定早于同一层里
 * `Redirect` 真正改写地址；写在父组件的 effect 里会晚于子组件的 Redirect。
 */
function AppDevRewriteMarker() {
  const [location] = useLocation()
  useLayoutEffect(() => {
    markHopNavigation(location)
  }, [location])
  return null
}

function RouteLoading() {
  return (
    <div className="flex min-h-screen items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
      <p>加载工作环境中...</p>
    </div>
  )
}
