import * as Sentry from "@sentry/react"
import { LayoutType, type SessionInfo } from "@/agent"
import { useOpenSessionFileQuery } from "@/components/session/use-open-session-file-query"
import { CenterPanel } from "../components/layout/CenterPanel"
import { ChatOnlyLayout } from "./ChatOnlyLayout"
import { ChatPreviewLayout } from "./ChatPreviewLayout"
import { DefaultLayout } from "./DefaultLayout"
import { SkillEditorLayout } from "./SkillEditorLayout"
import { SolutionGenerateLayout } from "./SolutionGenerateLayout"
import { BladeCoaLayout } from "./blade-coa-layout/BladeCoaLayout"
import { DynamicSolutionLayout } from "./dynamic-solution-layout/DynamicSolutionLayout"
import { SolutionAppWorkspace } from "./solution-app/SolutionAppWorkspace"

type SolutionRuntimeLayoutProps = {
  session: SessionInfo
  sessionId: string
  routeSolutionId: string
  dynamicManifestUrl?: string
  embeddedPreview?: boolean
}

export function SolutionRuntimeLayout({
  session,
  sessionId,
  routeSolutionId,
  dynamicManifestUrl,
  embeddedPreview = false,
}: SolutionRuntimeLayoutProps) {
  const layoutType = session.solution?.layout_type ?? LayoutType.Default
  const solutionId = session.solution_id ?? routeSolutionId
  useOpenSessionFileQuery(sessionId)

  // 向后兼容：旧会话的 solution_generate 在数据库里存的 layout_type 还是 skill-editor
  if (solutionId === "solution_generate") {
    return <SolutionGenerateLayout sessionId={sessionId} initialMessage={session.solution?.initial_message} />
  }

  if (layoutType === LayoutType.SolutionEditor) {
    return <SolutionGenerateLayout sessionId={sessionId} initialMessage={session.solution?.initial_message} />
  }
  if (layoutType === LayoutType.SkillEditor) {
    return <SkillEditorLayout sessionId={sessionId} initialMessage={session.solution?.initial_message} />
  }
  if (layoutType === LayoutType.BladeCoa && session.solution) {
    return (
      <BladeCoaLayout
        sessionId={sessionId}
        solution={session.solution}
        solutionRef={session.solution_ref}
        canonicalSolutionId={solutionId}
      />
    )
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
  if (layoutType === LayoutType.Custom && session.solution?.layout?.available) {
    return (
      <DynamicSolutionLayout
        session={session}
        sessionId={sessionId}
        solution={session.solution}
        manifestUrl={dynamicManifestUrl}
      />
    )
  }
  if (layoutType === LayoutType.Custom) {
    reportUnknownLayoutType({
      layoutType,
      routeSolutionId,
      sessionId,
      sessionSolutionId: session.solution_id ?? null,
    })
    return <DefaultLayout sessionId={sessionId} />
  }
  if (layoutType === LayoutType.Default) {
    if (embeddedPreview) {
      return <EmbeddedDefaultLayout sessionId={sessionId} />
    }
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

function EmbeddedDefaultLayout({ sessionId }: { sessionId: string }) {
  return (
    <div className="flex h-screen min-h-0 flex-col bg-[hsl(var(--background))]">
      <main className="min-h-0 flex-1">
        <CenterPanel sessionId={sessionId} />
      </main>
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
