import { useSessionStore } from "@/agent"
import { useEffect } from "react"
import { HomeContent } from "../components/home/HomeContent"
import { PendingConnectorConfigHost } from "../components/home/PendingConnectorConfigHost"
import { useCreateSession } from "../components/home/use-create-session"
import { SiteVisitsBadge } from "../components/layout/SiteVisitsBadge"
import { MobileHomePage } from "../components/mobile/MobileHomePage"
import { useIsMobile } from "../hooks/use-is-mobile"
import { useRenderModeStore } from "../stores/render-mode-store"

export function HomePage() {
  const clearActiveSession = useSessionStore((state) => state.clearActiveSession)
  const createSession = useCreateSession()
  const isMobile = useIsMobile()
  const lite = useRenderModeStore((state) => state.renderMode === "lite")

  useEffect(() => {
    clearActiveSession()
  }, [clearActiveSession])

  if (isMobile) {
    return <MobileHomePage lite={lite} />
  }

  return (
    <>
      <main className="relative flex h-full min-w-0 flex-1 items-start justify-center overflow-y-auto bg-background px-6 pt-[clamp(3rem,13vh,10rem)] pb-8">
        <SiteVisitsBadge className="absolute top-3 right-4" />
        <HomeContent
          lite={lite}
          onSendMessage={(
            text,
            attachments,
            isPlanningMode,
            isAppDevMode,
            model,
            thinkingEnabled,
            reasoningLevel,
            onUploadProgress,
            extras,
          ) =>
            createSession({
              text,
              attachments,
              isPlanningMode,
              isAppDevMode,
              model,
              thinkingEnabled,
              reasoningLevel,
              onUploadProgress,
              refs: extras?.refs,
              topicAssetRefs: extras?.topicAssetRefs,
              chatGroupId: extras?.chatGroupId,
            })
          }
        />
      </main>
      <PendingConnectorConfigHost />
    </>
  )
}
