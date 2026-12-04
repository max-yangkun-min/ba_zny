import { useChatGroupsEnabled } from "@/agent/hooks/use-chat-groups-enabled"
import type { SessionInfo } from "../../schemas/session"
import { isSkillEditorSession } from "./session-utils"
import { GitBranch } from "lucide-react"
import { lazy, Suspense, useState } from "react"

const SessionBranchesDialog = lazy(() => import("./SessionBranchesDialog"))

export function SessionBranchesButton({
  sessionId,
  session,
  onCheckout,
}: {
  sessionId: string
  session: Pick<SessionInfo, "solution_id">
  onCheckout?: () => void
}) {
  const groupsEnabled = useChatGroupsEnabled()
  const [open, setOpen] = useState(false)
  if (!groupsEnabled || isSkillEditorSession(session)) return null
  return (
    <>
      <button
        type="button"
        aria-label="对话分支"
        title="对话分支"
        aria-haspopup="dialog"
        aria-expanded={open}
        data-state={open ? "open" : "closed"}
        className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        onClick={(event) => {
          event.stopPropagation()
          setOpen(true)
        }}
      >
        <GitBranch size={14} aria-hidden="true" />
      </button>
      {open ? (
        <Suspense fallback={null}>
          <SessionBranchesDialog
            sessionId={sessionId}
            onClose={() => setOpen(false)}
            onCheckout={() => {
              setOpen(false)
              onCheckout?.()
            }}
          />
        </Suspense>
      ) : null}
    </>
  )
}
