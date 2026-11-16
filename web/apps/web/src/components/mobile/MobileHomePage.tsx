import { useSessionStore } from "@/agent"
import { useAgentAppearance } from "@/agent/api/public-config"
import { useEffect, useState } from "react"
import { GreetingHeader } from "../home/GreetingHeader"
import { HomeInput } from "../home/HomeInput"
import { PendingConnectorConfigHost } from "../home/PendingConnectorConfigHost"
import { useCreateSession } from "../home/use-create-session"
import { SiteNoticeBanner } from "../home/SiteNoticeBanner"
import { SiteVisitsBadge } from "../layout/SiteVisitsBadge"
import { MobileScenarioCards } from "./MobileScenarioCards"
import { MobileShell } from "./MobileShell"

export function MobileHomePage({ lite = false }: { lite?: boolean }) {
  const clearActiveSession = useSessionStore((state) => state.clearActiveSession)
  const createSession = useCreateSession()
  const [draft, setDraft] = useState("")
  const branding = useAgentAppearance()

  useEffect(() => {
    clearActiveSession()
  }, [clearActiveSession])

  return (
    <MobileShell title={branding.productName}>
      <SiteVisitsBadge className="shrink-0 justify-end px-4 pt-1" />
      {/* 通知条跟着内容一起滚动：内容最多 500 字，固定在上方会把问候语和输入框
          挤出 MobileShell 的视口且滚不到。 */}
      <SiteNoticeBanner className="mx-3 mt-2 shrink-0" scrollBody />
      <div className="flex min-h-0 flex-1 flex-col justify-center gap-5 overflow-y-auto px-4 py-6 [&_h1]:text-[22px]">
        <GreetingHeader />
        {!lite ? <MobileScenarioCards
            onSelectPrompt={(prompt) => {
              setDraft(prompt)
            }}
          /> : null}
      </div>
      <div className="ba-mobile-home-input mobile-input-compact border-t border-border bg-background px-3 pt-1.5 pb-[calc(env(safe-area-inset-bottom)+6px)]">
        <HomeInput
          lite={lite}
          value={draft}
          onValueChange={setDraft}
          onSend={(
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
      <PendingConnectorConfigHost />
    </MobileShell>
  )
}
