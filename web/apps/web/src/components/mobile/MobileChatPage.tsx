import { useSessionStore, useUiStore } from "@/agent"
import { useAgentAppearance } from "@/agent/api/public-config"
import { ChatView } from "@/agent/components/chat"
import { openSessionFileInPreview } from "@/agent/lib/open-session-file"
import { FolderClosed } from "lucide-react"
import { useState } from "react"
import { useLocation } from "wouter"
import { SessionSettingsMenu } from "../session/SessionSettingsMenu"
import { SessionGroupBreadcrumb } from "../layout/SessionGroupBreadcrumb"
import { SiteVisitsBadge } from "../layout/SiteVisitsBadge"
import { showsSiteVisits } from "@/lib/site-visits"
import { MobileFileDrawer } from "./MobileFileDrawer"
import { MobileFilePreview } from "./MobileFilePreview"
import { MobileShell } from "./MobileShell"
import { useRenderModeStore } from "@/stores/render-mode-store"

export function MobileChatPage() {
  const renderMode = useRenderModeStore((state) => state.renderMode)
  const [location] = useLocation()
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const session = useSessionStore(
    (state) => state.sessions.find((item) => item.id === state.activeSessionId),
  )
  const pushArtifact = useUiStore((state) => state.pushArtifact)
  const setMobilePreviewOpen = useUiStore((state) => state.setMobilePreviewOpen)
  const [fileDrawerOpen, setFileDrawerOpen] = useState(false)
  const branding = useAgentAppearance()

  if (!activeSessionId) {
    return (
      <MobileShell title={branding.productName}>
        <div className="grid flex-1 place-items-center text-sm text-[hsl(var(--muted-foreground))]">
          暂无活跃会话
        </div>
      </MobileShell>
    )
  }

  const handleOpenFile = async (path: string, name: string) => {
    // 仅在成功解析到文件后才切全屏预览并关抽屉；失败（文件不存在/请求出错）时留在文件树，
    // 避免关掉抽屉后展示空预览或上一个文件。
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
          <span className="min-w-0 truncate">{session?.intent?.trim() || "新会话"}</span>
        </span>
      }
      actions={
        <>
          {session && session.viewer_role !== "viewer" ? (
            <SessionSettingsMenu session={session} side="bottom" />
          ) : null}
          <button
            type="button"
            aria-label="查看文件"
            onClick={() => setFileDrawerOpen(true)}
            className="grid h-11 w-11 place-items-center rounded-lg text-[hsl(var(--muted-foreground))]"
          >
            <FolderClosed size={20} />
          </button>
        </>
      }
    >
      {/* 移动端顶栏放不下三项统计，改为标题栏下一行紧凑统计行（见 SiteVisitsBadge）。
          MobileChatPage 也被方案会话布局复用（ChatRouteBridge），所以和桌面端
          用同一个展示判据，只在 Chat 三处展示。 */}
      {showsSiteVisits(location) ? <SiteVisitsBadge className="shrink-0 justify-end px-3 pt-1" /> : null}
      {/* 共用网页版 ChatInput；轻量模式只收起附加控件，仍保留语音、上传、@ 和 /。 */}
      <ChatView
        sessionId={activeSessionId}
        renderMode={renderMode}
        classNames={{
          // chat-compact：移动端整体收紧字号（见 app.css）
          root: "flex-1 chat-compact",
          // 收窄两侧留白、拉近气泡间距，手机窄屏下更充分利用宽度
          messageListViewport: "px-2!",
          messageListContent: "px-0",
          messageListInner: "gap-6",
          // mobile-input-compact：输入框字号/图标调小（见 app.css）
          // pb-safe：补足底部安全区，避免发送/停止按钮落到 iPhone home indicator 下方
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
