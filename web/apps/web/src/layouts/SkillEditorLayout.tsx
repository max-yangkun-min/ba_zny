import { SkillCreatorWorkspace } from "../pages/SkillCreatorPage"

type SkillEditorLayoutProps = {
  sessionId: string
  initialMessage?: string | null
}

export function SkillEditorLayout({ sessionId, initialMessage }: SkillEditorLayoutProps) {
  return <SkillCreatorWorkspace sessionId={sessionId} initialMessage={initialMessage} />
}
