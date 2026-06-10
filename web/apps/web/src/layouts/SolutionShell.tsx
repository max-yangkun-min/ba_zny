import * as Sentry from "@sentry/react"
import { LayoutType, sessionsApi, useSessionStore } from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"
import { useEffect } from "react"
import { Redirect, useRoute } from "wouter"
import { ChatOnlyLayout } from "./ChatOnlyLayout"
import { ChatPreviewLayout } from "./ChatPreviewLayout"
import { DefaultLayout } from "./DefaultLayout"
import { SkillEditorLayout } from "./SkillEditorLayout"
import { BladeCoaLayout } from "./blade-coa-layout/BladeCoaLayout"
import { SolutionAppWorkspace } from "./solution-app/SolutionAppWorkspace"

type SolutionRouteParams = {
  solutionId?: string
  sessionId?: string
}

export function SolutionShell() {
  const [matched, params] = useRoute<SolutionRouteParams>("/sol/:solutionId/sess/:sessionId")
  const sessionId = matched ? params?.sessionId : null
  const routeSolutionId = matched ? params?.solutionId : null
  const { data: session, isError, isLoading } = useQuery({
    queryKey: ["session", sessionId, "solution-shell"],
    queryFn: () => sessionsApi.getSession(sessionId ?? ""),
    enabled: Boolean(sessionId),
  })

  useEffect(() => {
    if (session) {
      useSessionStore.getState().upsertSession(session)
    }
  }, [session])

  if (!sessionId || !routeSolutionId) {
    return <Redirect to="/chat" />
  }

  if (isError) {
    return <Redirect to="/chat" />
  }

  if (isLoading || !session) {
    return <RouteLoading />
  }

  const layoutType = session.solution?.layout_type ?? LayoutType.Default
  if (layoutType === LayoutType.SkillEditor) {
    return <SkillEditorLayout sessionId={sessionId} initialMessage={session.solution?.initial_message} />
  }
  if (layoutType === LayoutType.BladeCoa && session.solution) {
    return <BladeCoaLayout sessionId={sessionId} solution={session.solution} />
  }
  if (layoutType === LayoutType.ChatPreview && session.solution) {
    return <ChatPreviewLayout session={session} sessionId={sessionId} solution={session.solution} />
  }
  if (layoutType === LayoutType.ChatOnly) {
    return <ChatOnlyLayout session={session} sessionId={sessionId} />
  }
  if (layoutType === LayoutType.SolutionApp && session.solution) {
    return <SolutionAppWorkspace sessionId={sessionId} session={session} solution={session.solution} />
  }
  if (layoutType === LayoutType.Default) {
    return <DefaultLayout sessionId={sessionId} />
  }

  reportUnknownLayoutType({
    layoutType,
    routeSolutionId,
    sessionId,
    sessionSolutionId: session.solution_id ?? null,
  })
  return <DefaultLayout sessionId={sessionId} />
}

function RouteLoading() {
  return (
    <div className="flex min-h-screen items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
      <p>加载工作环境中...</p>
    </div>
  )
}

function reportUnknownLayoutType(context: {
  layoutType: string
  routeSolutionId: string
  sessionId: string
  sessionSolutionId: string | null
}) {
  const error = new Error(`Unknown solution layout_type: ${context.layoutType}`)
  Sentry.captureException(error, {
    tags: { area: "solution-shell" },
    extra: context,
  })
  // TODO: 接入统一错误监控后替换为项目级 reportError。
  console.error(error, context)
}
