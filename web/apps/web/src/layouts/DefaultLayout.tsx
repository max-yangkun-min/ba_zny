import { ChatRouteBridge } from "../components/layout/ChatRouteBridge"
import { UnifiedShell } from "../components/layout/UnifiedShell"
import { useIsMobile } from "../hooks/use-is-mobile"

type DefaultLayoutProps = {
  sessionId: string
}

/**
 * 方案会话（`/sol/.../sess/...`）的默认布局。布局类型要等会话详情返回才知道，这条路由
 * 进不了 ShellFrame 的静态外壳页表，所以在这里自己套外壳；手机上 ChatRouteBridge 走
 * 键盘感知的 MobileChatPage，不套外壳。
 */
export function DefaultLayout({ sessionId }: DefaultLayoutProps) {
  const isMobile = useIsMobile()
  const bridge = <ChatRouteBridge sessionId={sessionId} redirectSolutionSessions={false} />
  if (isMobile) return bridge
  return <UnifiedShell sidebarPolicy="session">{bridge}</UnifiedShell>
}
