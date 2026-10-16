import { ChatRouteBridge } from "../components/layout/ChatRouteBridge"
import { UnifiedShell } from "../components/layout/UnifiedShell"
import { useIsMobile } from "../hooks/use-is-mobile"

type DefaultLayoutProps = {
  sessionId: string
}

export function DefaultLayout({ sessionId }: DefaultLayoutProps) {
  const isMobile = useIsMobile()
  const bridge = <ChatRouteBridge sessionId={sessionId} redirectSolutionSessions={false} />
  if (isMobile) return bridge
  return <UnifiedShell>{bridge}</UnifiedShell>
}
