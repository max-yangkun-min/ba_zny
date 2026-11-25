import type { MiniappSummary } from "@blade-hq/agent-client"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@blade-hq/ui/components/collapsible"
import { ChevronRight } from "lucide-react"
import { type ReactNode, useState } from "react"
import type { SessionInfo } from "@/agent"
import { getSessionTimestamp } from "@/agent/components/session/session-utils"
import { getBrowserLocalStorage } from "../layout/sidebar-group-drag"

interface MiniappSessionGroup {
  app: MiniappSummary
  sessions: SessionInfo[]
}

export function splitMiniappSessions(sessions: readonly SessionInfo[], miniapps: readonly MiniappSummary[] = []) {
  const byName = new Map(miniapps.filter((app) => !app.hidden_by_me).map((app) => [app.name, app]))
  const regular: SessionInfo[] = []
  const groups = new Map<string, MiniappSessionGroup>()
  for (const session of sessions) {
    if (!session.pack) {
      regular.push(session)
      continue
    }
    const app = byName.get(session.pack)
    if (!app) continue
    let group = groups.get(app.name)
    if (!group) {
      group = { app, sessions: [] }
      groups.set(app.name, group)
    }
    group.sessions.push(session)
  }
  const miniappGroups = [...groups.values()]
  for (const group of miniappGroups) {
    group.sessions.sort((left, right) => getSessionTimestamp(right) - getSessionTimestamp(left))
  }
  return { regular, miniappGroups }
}

export function MiniappSessionSection({ group, userId, renderSession }: {
  group: MiniappSessionGroup
  userId: string
  renderSession: (session: SessionInfo) => ReactNode
}) {
  const key = `ba:miniapp-sessions:${JSON.stringify([userId, group.app.name])}`
  const [open, setOpen] = useState(() => getBrowserLocalStorage()?.getItem(key) === "open")
  return <Collapsible open={open} onOpenChange={(next) => {
    setOpen(next)
    const storage = getBrowserLocalStorage()
    if (next) storage?.setItem(key, "open")
    else storage?.removeItem(key)
  }}>
    <CollapsibleTrigger className="group/miniapp flex min-h-8 w-full items-center gap-1 rounded px-2 text-left text-[13px] text-muted-foreground hover:text-foreground">
      <ChevronRight size={13} className="shrink-0 transition-transform group-data-[state=open]/miniapp:rotate-90" aria-hidden="true" />
      <span className="truncate">{group.app.title}</span>
    </CollapsibleTrigger>
    <CollapsibleContent className="space-y-0.5 pl-3">{group.sessions.map(renderSession)}</CollapsibleContent>
  </Collapsible>
}
