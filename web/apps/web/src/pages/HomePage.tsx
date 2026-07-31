import { useSessionStore } from "@/agent"
import { useEffect } from "react"
import { HomeContent } from "../components/home/HomeContent"
import { useCreateSession } from "../components/home/use-create-session"
import { UnifiedShell } from "../components/layout/UnifiedShell"
import { MobileHomePage } from "../components/mobile/MobileHomePage"
import { useIsMobile } from "../hooks/use-is-mobile"

export function HomePage() {
  const clearActiveSession = useSessionStore((state) => state.clearActiveSession)
  const createSession = useCreateSession()
  const isMobile = useIsMobile()

  useEffect(() => {
    clearActiveSession()
  }, [clearActiveSession])

  if (isMobile) {
    return <MobileHomePage />
  }

  return (
    <UnifiedShell variant="home" showHeader={false}>
      <main className="relative flex h-full min-w-0 flex-1 items-center justify-center bg-[hsl(var(--background))] px-6 py-8">
        <HomeContent
          onSendMessage={(
            text,
            attachments,
            isPlanningMode,
            isAppDevMode,
            selectedScenario,
            model,
            thinkingEnabled,
            reasoningLevel,
            onUploadProgress,
          ) =>
            createSession({
              text,
              attachments,
              isPlanningMode,
              isAppDevMode,
              selectedScenario,
              model,
              thinkingEnabled,
              reasoningLevel,
              onUploadProgress,
            })
          }
        />
      </main>
    </UnifiedShell>
  )
}
