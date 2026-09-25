import { HoverRowActions } from "@/components/common/HoverRowActions"
import { SessionBranchesButton } from "@/agent/components/session/SessionBranchesButton"
import { IconButton } from "@/components/common/IconButton"
import { cn } from "@/lib/utils"
import { ChevronRight, MessageSquare, Trash2 } from "lucide-react"
import type { SidebarSession } from "./session-tree"

/** 侧栏底部的草稿区：还没加入项目的软件工厂对话，可展开收起。 */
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
    <section aria-labelledby="factory-sidebar-drafts-heading" className="mb-3">
      <button
        type="button"
        onClick={onToggleExpanded}
        className="flex h-9 w-full items-center gap-3 pl-2.5 pr-0.5 text-left text-[13px] font-medium leading-[18px] tracking-[-0.09px] text-muted-foreground hover:text-foreground"
        title={expanded ? "收起草稿" : "展开草稿"}
        aria-expanded={expanded}
      >
        <span id="factory-sidebar-drafts-heading">草稿</span>
        <span className="ml-auto tabular-nums">{drafts.length}</span>
        <ChevronRight
          size={14}
          style={{
            transitionDuration: "var(--motion-duration-fast)",
            transitionTimingFunction: "var(--motion-ease-enter)",
          }}
          className={cn("ml-1 transition-transform", expanded && "rotate-90")}
        />
      </button>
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
