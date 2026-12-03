import { useAgentAppearance } from "@/agent/api/public-config"
import type { FactoryDraftSession } from "@/components/agent-board/api/types"
import { FactoryWorkspaceSidebar } from "@/components/agent-board/FactoryWorkspaceSidebar"
import { MobileFactoryPanelDrawer } from "@/components/mobile/factory/MobileFactoryPanelDrawer"
import {
  MobileFactoryNavigationLoading,
  startMobileFactoryNavigation,
} from "@/components/mobile/factory/MobileFactoryNavigationLoading"
import { useMediaQuery } from "@/hooks/use-media-query"
import { PanelLeft } from "lucide-react"
import { type ReactNode, useEffect, useState } from "react"
import { useLocation, useSearch } from "wouter"

export function SoftwareFactoryLayout({
  drafts,
  onOpenDraft,
  onCreateConversation,
  onOpenSession,
  onRenameSession,
  onRemoveSession,
  children,
}: {
  drafts: FactoryDraftSession[]
  onOpenDraft: (sessionId: string) => void
  onCreateConversation: (projectId: number) => void | Promise<void>
  onOpenSession: (projectId: number, sessionId: string) => void
  onRenameSession: (projectId: number, sessionId: string, title: string) => Promise<void>
  onRemoveSession: (projectId: number, sessionId: string) => Promise<void>
  children: ReactNode
}) {
  const { softwareFactoryTitle } = useAgentAppearance()
  const [location] = useLocation()
  const route = [location, useSearch()].join("?")
  const isMobile = useMediaQuery("(max-width: 1024px)")
  const [sidebarVisible, setSidebarVisible] = useState(
    () => typeof window === "undefined" || !window.matchMedia("(max-width: 900px)").matches,
  )
  const [mobileSessionLoading, setMobileSessionLoading] = useState(false)

  useEffect(() => {
    if (isMobile && route.startsWith("/")) setSidebarVisible(false)
  }, [isMobile, route])

  const openOnMobile = (open: () => void) => {
    startMobileFactoryNavigation(
      () => {
        setSidebarVisible(false)
        setMobileSessionLoading(true)
      },
      open,
    )
  }

  return (
    <div className="relative flex h-full min-h-0 bg-background text-foreground">
      {isMobile && mobileSessionLoading ? <MobileFactoryNavigationLoading /> : null}
      {isMobile ? (
        <>
          <button
            type="button"
            onClick={() => setSidebarVisible(true)}
            title="展开左侧栏"
            aria-label="展开左侧栏"
            className="absolute left-2 top-2 z-40 grid h-10 w-10 place-items-center rounded-[12px] border border-border bg-card/95 text-foreground backdrop-blur"
          >
            <PanelLeft size={18} />
          </button>
          <MobileFactoryPanelDrawer
            open={sidebarVisible}
            onOpenChange={setSidebarVisible}
            side="left"
            title={softwareFactoryTitle}
            showHeader={false}
          >
            <FactoryWorkspaceSidebar
              currentProject={null}
              currentSessions={[]}
              drafts={drafts}
              activeSessionId={null}
              collapsed={false}
              creatingConversation={false}
              onToggle={() => setSidebarVisible((visible) => !visible)}
              onCreateConversation={async (projectId) => {
                await onCreateConversation(projectId)
                setSidebarVisible(false)
              }}
              onSelectDraft={(sessionId) => openOnMobile(() => onOpenDraft(sessionId))}
              onSelectSession={(projectId, sessionId) =>
                openOnMobile(() => onOpenSession(projectId, sessionId))
              }
              onRenameSession={onRenameSession}
              onRemoveSession={(projectId, sessionId) => void onRemoveSession(projectId, sessionId)}
            />
          </MobileFactoryPanelDrawer>
        </>
      ) : (
        <FactoryWorkspaceSidebar
          currentProject={null}
          currentSessions={[]}
          drafts={drafts}
          activeSessionId={null}
          collapsed={!sidebarVisible}
          creatingConversation={false}
          onToggle={() => setSidebarVisible((visible) => !visible)}
          onCreateConversation={onCreateConversation}
          onSelectDraft={onOpenDraft}
          onSelectSession={onOpenSession}
          onRenameSession={onRenameSession}
          onRemoveSession={(projectId, sessionId) => void onRemoveSession(projectId, sessionId)}
        />
      )}
      <div className="min-w-0 flex-1 overflow-y-auto">{children}</div>
    </div>
  )
}
