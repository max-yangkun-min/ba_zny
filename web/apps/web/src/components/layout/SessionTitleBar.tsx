import { useAgentAppearance } from "@/agent/api/public-config"
import { getSceneSessionTitle } from "@/lib/app-scene"
import { isReadOnlySession } from "@blade-hq/agent-client/internal"
import { getSessionTitleWithoutInternalId, withPersonalAgentIntentPrefix } from "../session/session-list-utils"
import {
  patchSessionCaches,
  sessionsApi,
  useSessionDetail,
  useSessionMode,
  useSessionStore,
} from "@/agent"
import { Lightbulb, Pencil } from "lucide-react"
import { useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { SessionGroupBreadcrumb } from "./SessionGroupBreadcrumb"

export function SessionTitleBar() {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const session = useSessionDetail(activeSessionId)
  const mode = useSessionMode(activeSessionId)
  const queryClient = useQueryClient()
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState("")
  const [titleSaving, setTitleSaving] = useState(false)
  const titleInputRef = useRef<HTMLInputElement | null>(null)
  const saveTitleGenRef = useRef(0)
  const titleSessionRef = useRef<string | null | undefined>(undefined)

  const { skillEditorTitle } = useAgentAppearance()
  const sessionIntent = session ? getSessionTitleWithoutInternalId(session, "") : ""
  const title = getSceneSessionTitle(session?.solution_id ?? session?.solution?.id, sessionIntent, skillEditorTitle) || "Blade"
  const isOwner = !isReadOnlySession(null, session)

  const beginEditTitle = useCallback(() => {
    if (!session || !isOwner) return
    setTitleDraft(getSessionTitleWithoutInternalId(session, ""))
    setEditingTitle(true)
  }, [isOwner, session])

  const cancelEditTitle = useCallback(() => {
    setEditingTitle(false)
    setTitleDraft("")
  }, [])

  const saveTitle = useCallback(async () => {
    if (!session || titleSaving) return
    const savedSessionId = session.id
    const gen = ++saveTitleGenRef.current
    const next = withPersonalAgentIntentPrefix(session, titleDraft)
    if (next === (session.intent ?? "").trim()) {
      cancelEditTitle()
      return
    }

    setTitleSaving(true)
    try {
      const updated = await sessionsApi.updateSession(savedSessionId, { intent: next })
      patchSessionCaches(savedSessionId, {
        intent: updated.intent,
        updated_at: updated.updated_at,
      })
      await queryClient.invalidateQueries({ queryKey: ["sessions"] })
      if (saveTitleGenRef.current === gen) {
        cancelEditTitle()
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "请稍后再试"
      toast.error(`标题保存失败：${message}`)
    } finally {
      if (saveTitleGenRef.current === gen) {
        setTitleSaving(false)
      }
    }
  }, [cancelEditTitle, queryClient, session, titleDraft, titleSaving])

  useEffect(() => {
    if (!editingTitle) return
    titleInputRef.current?.focus()
    titleInputRef.current?.select()
  }, [editingTitle])

  useEffect(() => {
    if (titleSessionRef.current === activeSessionId) return
    titleSessionRef.current = activeSessionId
    setEditingTitle(false)
    setTitleDraft("")
    setTitleSaving(false)
  }, [activeSessionId])

  return (
    <div className="flex min-w-0 items-center gap-2 px-2 sm:px-4">
      <SessionGroupBreadcrumb />
      {activeSessionId && mode === "planning" && (
        <span className="hidden h-6 shrink-0 items-center gap-1 rounded-full border border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] px-2 text-[11px] text-[hsl(var(--swf-warning))] sm:inline-flex">
          <Lightbulb size={12} />
          规划模式
        </span>
      )}
      {activeSessionId && session && !session.is_persistent ? (
        <span className="hidden h-6 shrink-0 items-center rounded-full border border-[hsl(var(--muted-foreground))/0.35] bg-[hsl(var(--muted-foreground))/0.12] px-2 text-[11px] text-muted-foreground sm:inline-flex">
          临时会话
        </span>
      ) : null}
      {editingTitle ? (
        <input
          ref={titleInputRef}
          type="text"
          value={titleDraft}
          disabled={titleSaving}
          onChange={(event) => setTitleDraft(event.target.value)}
          onBlur={() => void saveTitle()}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault()
              void saveTitle()
            }
            if (event.key === "Escape") {
              event.preventDefault()
              cancelEditTitle()
            }
          }}
          className="h-7 min-w-0 max-w-[min(44vw,520px)] rounded-md border border-border bg-background px-2.5 text-[14px] text-foreground outline-none transition-colors focus:border-ring disabled:opacity-60"
          aria-label="编辑对话标题"
        />
      ) : (
        <div className="group/title flex min-w-0 items-center gap-1.5">
          <div className="truncate text-[14px] font-medium text-foreground">{title}</div>
          {activeSessionId && isOwner ? (
            <button
              type="button"
              onClick={beginEditTitle}
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 [@media(hover:none)]:opacity-100 transition-[opacity,background-color,color] hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-ring focus:outline-none group-hover/title:opacity-100"
              aria-label="编辑对话标题"
              title="编辑标题"
            >
              <Pencil size={14} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      )}
    </div>
  )
}
