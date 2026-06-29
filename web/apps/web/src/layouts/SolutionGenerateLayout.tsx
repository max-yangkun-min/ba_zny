import { SolutionGenerateWorkspace } from "../pages/SolutionGeneratePage"

type SolutionGenerateLayoutProps = {
  sessionId: string
  initialMessage?: string | null
}

export function SolutionGenerateLayout({ sessionId, initialMessage }: SolutionGenerateLayoutProps) {
  return <SolutionGenerateWorkspace sessionId={sessionId} initialMessage={initialMessage} />
}
