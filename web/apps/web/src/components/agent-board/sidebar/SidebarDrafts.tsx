import { HoverRowActions } from "@/components/common/HoverRowActions"
import { SessionBranchesButton } from "@/agent/components/session/SessionBranchesButton"
import { IconButton } from "@/components/common/IconButton"
import { cn } from "@/lib/utils"
import { MessageSquare, Trash2 } from "lucide-react"
import { SidebarSectionHeader } from "./SidebarSectionHeader"
import type { SidebarSession } from "./session-tree"

export function SidebarDrafts({
  drafts,
  expanded,
  activeSessionId,
  getSessionTitle,
  onToggleExpanded,
  onSelectDraft,
  onDeleteDraft,
}: {
  drafts: SidebarSession[]
  expanded: boolean
  activeSessionId: string | null
  getSessionTitle: (session: SidebarSession) => string
  onToggleExpanded: () => void
  onSelectDraft?: (sessionId: string) => void
  onDeleteDraft: (draft: SidebarSession) => void
}) {
  return (
    <section aria-label="草稿" className="group/section mb-3">
      <SidebarSectionHeader
        label="草稿"
        expanded={expanded}
        onToggle={onToggleExpanded}
        trailing={<span className="pr-2 tabular-nums">{drafts.length}</span>}
      />
      <div className={cn("motion-reveal", expanded && "open")}>
        <div className="motion-reveal-inner" inert={!expanded || undefined}>
          <div className="max-h-48 overflow-y-auto">
            {drafts.map((draft) => {
              const active = draft.session_id === activeSessionId
              return (
                <div
                  key={draft.session_id}
                  className={`hover-row group/draft flex items-center rounded-[10px] ${
                    active
                      ? "bg-sidebar-item-active [--hover-row-surface:hsl(var(--sidebar-item-active))]"
                      : "hover:bg-sidebar-item-hover hover:[--hover-row-surface:hsl(var(--sidebar-item-hover))]"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onSelectDraft?.(draft.session_id)}
                    className={`flex h-9 min-w-0 flex-1 items-center gap-2 rounded-[10px] pl-2 pr-2 text-left text-xs ${
                      active
                        ? "text-foreground"
                        : "text-secondary-foreground group-hover/draft:text-foreground"
                    }`}
                    title={getSessionTitle(draft)}
                  >
                    <MessageSquare size={16} className="shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate">{getSessionTitle(draft)}</span>
                  </button>
                  <HoverRowActions className="pr-1">
                    <SessionBranchesButton session={draft} sessionId={draft.session_id} onCheckout={() => onSelectDraft?.(draft.session_id)} />
                    <IconButton
                      icon={Trash2}
                      label="删除草稿"
                      size="sm"
                      tone="danger"
                      onClick={() => onDeleteDraft(draft)}
                    />
                  </HoverRowActions>
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </section>
  )
}
