import { apiFetch, sessionsApi, useSessionStore } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { useEffect, useMemo } from "react"
import { Redirect, useParams } from "wouter"
import { SolutionRuntimeLayout } from "./SolutionRuntimeLayout"
import {
  appDevBoardProjectQueryKey,
  fetchAppDevBoardProject,
} from "@/components/layout/app-dev-board-project"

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
  const routeSolutionId = params.solutionId ?? null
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

  const dynamicManifestUrl =
    fileFromSessionId && runtimeSession?.solution?.layout?.available
      ? `/api/sessions/${encodeURIComponent(fileFromSessionId)}/solution-layout/manifest?v=${encodeURIComponent(previewVersion)}`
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
        fallback={
          <SolutionRuntimeLayout
            session={runtimeSession}
            sessionId={sessionId}
            routeSolutionId={routeSolutionId}
            dynamicManifestUrl={dynamicManifestUrl}
            embeddedPreview={embeddedPreview}
          />
        }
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
  })

  if (projectQuery.isLoading) {
    return <RouteLoading />
  }

  if (projectQuery.isError || !projectQuery.data) {
    return fallback
  }

  return <Redirect to={`/p/${projectQuery.data.id}/chat/${sessionId}`} />
}

function RouteLoading() {
  return (
    <div className="flex min-h-screen items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
      <p>加载工作环境中...</p>
    </div>
  )
}
