import { getSessionTitleWithoutInternalId } from "../session/session-list-utils"
import { useSessionDetail, useSessionStore, useUiStore } from "@/agent"
import { useAgentAppearance } from "@/agent/api/public-config"
import { ChatView } from "@/agent/chat-host/ChatView"
import { openSessionFileInPreview } from "@/agent/lib/open-session-file"
import { FolderClosed } from "lucide-react"
import { useState } from "react"
import { useLocation } from "wouter"
import { SessionSettingsMenu } from "../session/SessionSettingsMenu"
import { SessionTrajectorySwitcher } from "../session/SessionTrajectorySwitcher"
import { SessionGroupBreadcrumb } from "../layout/SessionGroupBreadcrumb"
import { SiteVisitsBadge } from "../layout/SiteVisitsBadge"
import { showsSiteVisits } from "@/lib/site-visits"
import { MobileFileDrawer } from "./MobileFileDrawer"
import { MobileFilePreview } from "./MobileFilePreview"
import { MobileMiniappMenu } from "./MobileMiniappMenu"
import { MobileShell } from "./MobileShell"

export function MobileChatPage({ rightTarget }: { rightTarget: string | null }) {
  const [location] = useLocation()
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const session = useSessionDetail(activeSessionId)
  const pushArtifact = useUiStore((state) => state.pushArtifact)
  const setMobilePreviewOpen = useUiStore((state) => state.setMobilePreviewOpen)
  const [fileDrawerOpen, setFileDrawerOpen] = useState(false)
  const branding = useAgentAppearance()

  if (!activeSessionId) {
    return (
      <MobileShell title={branding.productName}>
        <div className="grid flex-1 place-items-center text-sm text-muted-foreground">
          暂无活跃会话
        </div>
      </MobileShell>
    )
  }

  const handleOpenFile = async (path: string, name: string) => {
    const opened = await openSessionFileInPreview(activeSessionId, path, name, pushArtifact)
    if (!opened) return
    setMobilePreviewOpen(true)
    setFileDrawerOpen(false)
  }

  return (
    <MobileShell
      title={
        <span className="inline-flex min-w-0 max-w-full items-center justify-center gap-1">
          <SessionGroupBreadcrumb />
          <span className="min-w-0 truncate">{session ? getSessionTitleWithoutInternalId(session, "新会话") : "新会话"}</span>
        </span>
      }
      actions={
        <>
          <SessionTrajectorySwitcher sessionId={activeSessionId} compact />
          {session && session.viewer_role !== "viewer" ? (
            <SessionSettingsMenu session={session} side="bottom" />
          ) : null}
          <MobileMiniappMenu sessionId={activeSessionId} rightTarget={rightTarget} />
          <button
            type="button"
            aria-label="查看文件"
            onClick={() => setFileDrawerOpen(true)}
            className="grid h-11 w-11 place-items-center rounded-lg text-muted-foreground"
          >
            <FolderClosed size={20} />
          </button>
        </>
      }
    >
      {showsSiteVisits(location) ? <SiteVisitsBadge className="shrink-0 justify-end px-3 pt-1" /> : null}
      <ChatView
        sessionId={activeSessionId}
        classNames={{
          root: "flex-1 chat-compact",
          messageListViewport: "px-2!",
          messageListContent: "px-0",
          messageListInner: "gap-6",
          chatInputRoot: "mobile-input-compact pb-[env(safe-area-inset-bottom)]",
        }}
      />
      <MobileFileDrawer
        open={fileDrawerOpen}
        onOpenChange={setFileDrawerOpen}
        sessionId={activeSessionId}
        onOpenFile={handleOpenFile}
      />
      <MobileFilePreview
        onClose={() => {
          setMobilePreviewOpen(false)
          setFileDrawerOpen(true)
        }}
      />
    </MobileShell>
  )
}
