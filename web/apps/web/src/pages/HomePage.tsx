import { useSessionStore } from "@/agent"
import { useEffect } from "react"
import { CreateAnonymousSessionButton } from "../components/home/CreateAnonymousSessionButton"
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
    // 左侧栏外壳由路由外层的 ShellFrame 常驻渲染（与聊天页共用一份，切页不重挂载）。
    <>
      <main className="relative flex h-full min-w-0 flex-1 items-center justify-center bg-background px-6 py-8">
        {/* 顶部右侧：落在 main 的上内边距里，不挤占中间的问候语与输入框 */}
        <SiteVisitsBadge className="absolute top-3 right-4" />
        <HomeContent
          lite={lite}
          launcher={<CreateAnonymousSessionButton />}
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
      {/* 首条消息前缺配置时的表单宿主；草稿状态在 store 里，挂哪一层都一样。 */}
      <PendingConnectorConfigHost />
    </>
  )
}
