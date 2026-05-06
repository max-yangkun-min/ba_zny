import { ChatRouteBridge } from "../components/layout/ChatRouteBridge"

type DefaultLayoutProps = {
  sessionId: string
}

export function DefaultLayout({ sessionId }: DefaultLayoutProps) {
  return <ChatRouteBridge sessionId={sessionId} redirectSolutionSessions={false} />
}
