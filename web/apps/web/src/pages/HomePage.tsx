import { useSessionStore } from "@/agent"
import { useEffect } from "react"
import { HomeContent } from "../components/home/HomeContent"
import { PendingConnectorConfigHost } from "../components/home/PendingConnectorConfigHost"
import { SiteNoticeBanner } from "../components/home/SiteNoticeBanner"
import { useCreateSession } from "../components/home/use-create-session"
import { SiteVisitsBadge } from "../components/layout/SiteVisitsBadge"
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
    <>
      <main className="relative flex h-full min-w-0 flex-1 items-start justify-center overflow-y-auto bg-background px-6 py-8">
        <SiteVisitsBadge className="absolute top-3 right-4" />
        {/* 整列撑满可用高度，HomeContent 的 my-auto 才能继续把问候语和输入框
            居中；通知条不占用这块剩余空间之外的布局。 */}
        <div className="flex min-h-full w-full flex-col items-center justify-center gap-4">
          <SiteNoticeBanner className="w-full max-w-[810px]" />
          <HomeContent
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
        </div>
      </main>
      <PendingConnectorConfigHost />
    </>
  )
}
