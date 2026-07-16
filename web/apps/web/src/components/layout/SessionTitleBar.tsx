import {
  apiFetch,
  sessionsApi,
  useSessionStore,
} from "@blade-hq/agent-kit/react"
import { Lightbulb, Pencil } from "lucide-react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { SessionSettingsMenu } from "../session/SessionSettingsMenu"

type RuntimeInstance = {
  id: string
  label?: string | null
  online?: boolean
}

type RuntimeListResponse = {
  instances?: RuntimeInstance[]
}

function useSessionRuntimeLabel(runtimeType?: string | null, daemonId?: string | null) {
  const daemonListQuery = useQuery({
    queryKey: ["daemon-list"],
    queryFn: () => apiFetch<RuntimeListResponse>("/api/daemon/instances"),
    enabled: runtimeType === "daemon" && Boolean(daemonId),
    refetchInterval: 5000,
    retry: false,
  })

  return useMemo(() => {
    if (runtimeType !== "daemon" || !daemonId) return "Blade 沙盒"

    const daemon = daemonListQuery.data?.instances?.find((instance) => instance.id === daemonId)
    if (daemon) {
      const name = daemon.label?.trim() || daemon.id
      return daemon.online === false ? `${name}（离线）` : name
    }

    if (daemonListQuery.data) {
      const shortId = daemonId.length > 8 ? daemonId.slice(-8) : daemonId
      return `${shortId}（已删除）`
    }

    return "Daemon"
  }, [daemonId, daemonListQuery.data?.instances, runtimeType])
}

export function SessionTitleBar() {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const session = useSessionStore((state) =>
    state.sessions.find((item) => item.id === activeSessionId),
  )
  const patchSession = useSessionStore((state) => state.patchSession)
  const mode = useSessionStore((state) =>
    activeSessionId ? (state.modes[activeSessionId] ?? "executing") : "executing",
  )
  const queryClient = useQueryClient()
  const runtimeLabel = useSessionRuntimeLabel(session?.runtime_type, session?.daemon_id)

  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState("")
  const [titleSaving, setTitleSaving] = useState(false)
  const titleInputRef = useRef<HTMLInputElement | null>(null)
  const saveTitleGenRef = useRef(0)
  const titleSessionRef = useRef<string | null | undefined>(undefined)

  const sessionIntent = session?.intent?.trim()
  const title =
    session?.solution?.id === "skill_editor" && sessionIntent === "Skill Editor"
      ? session.solution.name
      : sessionIntent || "Blade"
  const isOwner = session?.viewer_role !== "viewer"

  const beginEditTitle = useCallback(() => {
    if (!session || !isOwner) return
    setTitleDraft(session.intent?.trim() ?? "")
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
    const next = titleDraft.trim()
    if (next === (session.intent ?? "").trim()) {
      cancelEditTitle()
      return
    }

    setTitleSaving(true)
    try {
      const updated = await sessionsApi.updateSession(savedSessionId, { intent: next })
      patchSession(savedSessionId, {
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
  }, [cancelEditTitle, patchSession, queryClient, session, titleDraft, titleSaving])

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
      {activeSessionId && mode === "planning" && (
        <span className="hidden h-8 shrink-0 items-center gap-1.5 rounded-full border border-amber-500/35 bg-amber-500/12 px-3 font-mono text-[11px] text-amber-300 sm:inline-flex">
          <Lightbulb size={12} />
          规划模式
        </span>
      )}
      {activeSessionId && session && !session.is_persistent ? (
        <span className="hidden h-8 shrink-0 items-center rounded-full border border-[hsl(var(--muted-foreground))/0.35] bg-[hsl(var(--muted-foreground))/0.12] px-3 font-mono text-[11px] text-[hsl(var(--muted-foreground))] sm:inline-flex">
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
          className="h-8 min-w-0 max-w-[min(44vw,520px)] rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2.5 font-mono text-[13px] text-[hsl(var(--foreground))] outline-none transition-colors focus:border-[hsl(var(--ring))] disabled:opacity-60"
          aria-label="编辑对话标题"
        />
      ) : (
        <div className="group/title flex min-w-0 items-center gap-1.5">
          <div className="truncate font-mono text-[13px] text-[hsl(var(--muted-foreground))]">
            {title}
          </div>
          <span
            className="hidden h-6 shrink-0 items-center rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/60 px-2 font-mono text-[10px] text-[hsl(var(--muted-foreground))] sm:inline-flex"
            title={`当前运行时：${runtimeLabel}`}
          >
            {runtimeLabel}
          </span>
          {activeSessionId && isOwner ? (
            <button
              type="button"
              onClick={beginEditTitle}
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] opacity-0 transition-[opacity,background-color,color] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none group-hover/title:opacity-100"
              aria-label="编辑对话标题"
              title="编辑标题"
            >
              <Pencil size={13} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      )}
      {activeSessionId && session && isOwner ? (
        <SessionSettingsMenu session={session} side="bottom" />
      ) : null}
    </div>
  )
}
