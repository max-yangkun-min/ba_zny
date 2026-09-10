import { useSessionStore } from "@/agent"
import { useEffect } from "react"
import { HomeContent } from "../components/home/HomeContent"
import { PendingConnectorConfigHost } from "../components/home/PendingConnectorConfigHost"
import { useCreateSession } from "../components/home/use-create-session"
import { UnifiedShell } from "../components/layout/UnifiedShell"
import { SiteVisitsBadge } from "../components/layout/SiteVisitsBadge"
import { useSidebarPreference } from "../components/layout/use-sidebar-preference"
import { MobileHomePage } from "../components/mobile/MobileHomePage"
import { useIsMobile } from "../hooks/use-is-mobile"
import { useRenderModeStore } from "../stores/render-mode-store"

export function HomePage() {
  const clearActiveSession = useSessionStore((state) => state.clearActiveSession)
  const createSession = useCreateSession()
  const isMobile = useIsMobile()
  const lite = useRenderModeStore((state) => state.renderMode === "lite")
  // 跟聊天页共用同一份侧栏偏好（展开/图标栏 + 拖拽宽度）——不接的话，聊天页
  // 收起侧栏后点"新建对话"会看到侧栏又弹开，在这里收起也不会被聊天页记住。
  const {
    desktopSidebarMode,
    desktopSidebarExpandedSize,
    handleSidebarModeChange,
    handleSidebarExpandedSizeChange,
  } = useSidebarPreference()

  useEffect(() => {
    clearActiveSession()
  }, [clearActiveSession])

  if (isMobile) {
    return <MobileHomePage lite={lite} />
  }

  return (
    <UnifiedShell
      variant="home"
      showHeader={false}
      // 传 desktopSidebarMode（用户真实偏好）而不是 sidebarMode（当前渲染值）：
      // 后者是聊天页/新建对话页共用的同一个 store 字段，聊天页在 768–1359px
      // 因文件区放不下三栏会把它临时收成 rail（不置位 userAdjustedSidebar），
      // 这个临时值会一直留在 sidebarMode 里，直到用户在聊天页显式再调一次。
      // 新建对话页没有文件区、没有这条"放不下就收起"的理由，不该继承这个
      // 临时状态——用 desktopSidebarMode 才能拿到用户真正选的那个值。
      sidebarMode={desktopSidebarMode}
      desktopSidebarMode={desktopSidebarMode}
      desktopSidebarExpandedSize={desktopSidebarExpandedSize}
      onSidebarModeChange={handleSidebarModeChange}
      onSidebarExpandedSizeChange={handleSidebarExpandedSizeChange}
    >
      <main className="relative flex h-full min-w-0 flex-1 items-center justify-center bg-[hsl(var(--background))] px-6 py-8">
        {/* 顶部右侧：落在 main 的上内边距里，不挤占中间的问候语与输入框 */}
        <SiteVisitsBadge className="absolute top-3 right-4" />
        <HomeContent
          lite={lite}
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
            extras,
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
              kbIds: extras?.kbIds,
            })
          }
        />
      </main>
      {/* 首条消息前缺配置时的表单宿主；草稿状态在 store 里，挂哪一层都一样。 */}
      <PendingConnectorConfigHost />
    </UnifiedShell>
  )
}
