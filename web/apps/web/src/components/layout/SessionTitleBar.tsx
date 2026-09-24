import {
  apiFetch,
  sessionsApi,
  useSessionStore,
} from "@/agent"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@blade-hq/ui/composites/tooltip"
import { Bot, Lightbulb, Monitor, Pencil } from "lucide-react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { SessionGroupBreadcrumb } from "./SessionGroupBreadcrumb"

type RuntimeInstance = {
  id: string
  label?: string | null
  online?: boolean
  agent_runtimes?: Array<{
    id: string
    display_name?: string | null
    provider?: string | null
  }>
}

type RuntimeListResponse = {
  instances?: RuntimeInstance[]
}

type SessionRuntimeLabel = {
  computerName: string
  agentName: string
  status?: string
}

function useSessionRuntimeLabel(
  runtimeType?: string | null,
  daemonId?: string | null,
  agentRuntimeId?: string | null,
) : SessionRuntimeLabel | null {
  const daemonListQuery = useQuery({
    queryKey: ["daemon-list"],
    queryFn: () => apiFetch<RuntimeListResponse>("/api/daemon/instances"),
    enabled: (runtimeType === "daemon" || runtimeType === "native") && Boolean(daemonId),
    refetchInterval: 5000,
    retry: false,
  })

  return useMemo<SessionRuntimeLabel | null>(() => {
    if (runtimeType === "sandbox") {
      return { computerName: "云电脑沙盒", agentName: "BladeAgent" }
    }
    // Newly created sessions are registered optimistically before the server
    // returns the runtime binding. Do not guess here: a missing runtime type
    // must not briefly look like the cloud sandbox.
    if ((runtimeType !== "daemon" && runtimeType !== "native") || !daemonId) return null

    const daemon = daemonListQuery.data?.instances?.find((instance) => instance.id === daemonId)
    if (daemon) {
      const name = daemon.label?.trim() || daemon.id
      const agent =
        runtimeType === "native"
          ? daemon.agent_runtimes?.find((runtime) => runtime.id === agentRuntimeId)
          : null
      if (runtimeType === "native" && !agent) return null
      const agentName = agent?.display_name?.trim() || agent?.provider?.trim() || "BladeAgent"
      return {
        computerName: name,
        agentName,
        ...(daemon.online === false ? { status: "离线" } : {}),
      }
    }

    return null
  }, [agentRuntimeId, daemonId, daemonListQuery.data, runtimeType])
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
  const runtimeLabel = useSessionRuntimeLabel(
    session?.runtime_type,
    session?.daemon_id,
    session?.agent_runtime_id,
  )
  const needsRuntimeBinding = Boolean(
    session &&
      session.runtime_type !== "sandbox" &&
      (!session.runtime_type ||
        !session.daemon_id ||
        (session.runtime_type === "native" && !session.agent_runtime_id)),
  )
  const sessionDetailQuery = useQuery({
    queryKey: ["session-runtime-binding", activeSessionId],
    queryFn: () => sessionsApi.getSession(activeSessionId!),
    enabled: Boolean(activeSessionId && needsRuntimeBinding),
    retry: false,
    staleTime: 30_000,
  })

  useEffect(() => {
    const detail = sessionDetailQuery.data
    if (!detail || !activeSessionId || detail.id !== activeSessionId) return
    patchSession(activeSessionId, {
      runtime_type: detail.runtime_type,
      daemon_id: detail.daemon_id,
      agent_runtime_id: detail.agent_runtime_id,
      workspace_path: detail.workspace_path,
      updated_at: detail.updated_at,
    })
  }, [activeSessionId, patchSession, sessionDetailQuery.data])

  const runtimeLabelText = runtimeLabel
    ? `${runtimeLabel.computerName}.${runtimeLabel.agentName}${runtimeLabel.status ? `（${runtimeLabel.status}）` : ""}`
    : ""

  const [editingTitle, setEditingTitle] = useState(false)
  const [runtimeTooltipOpen, setRuntimeTooltipOpen] = useState(false)
  const [titleDraft, setTitleDraft] = useState("")
  const [titleSaving, setTitleSaving] = useState(false)
  const titleInputRef = useRef<HTMLInputElement | null>(null)
  const runtimeTooltipWasOpenRef = useRef(false)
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
    setRuntimeTooltipOpen(false)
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
      <SessionGroupBreadcrumb />
      {activeSessionId && mode === "planning" && (
        <span className="hidden h-6 shrink-0 items-center gap-1 rounded-full border border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] px-2 text-[11px] text-[hsl(var(--swf-warning))] sm:inline-flex">
          <Lightbulb size={12} />
          规划模式
        </span>
      )}
      {activeSessionId && session && !session.is_persistent ? (
        <span className="hidden h-6 shrink-0 items-center rounded-full border border-[hsl(var(--muted-foreground))/0.35] bg-[hsl(var(--muted-foreground))/0.12] px-2 text-[11px] text-[hsl(var(--muted-foreground))] sm:inline-flex">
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
          className="h-7 min-w-0 max-w-[min(44vw,520px)] rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2.5 text-[14px] text-[hsl(var(--foreground))] outline-none transition-colors focus:border-[hsl(var(--ring))] disabled:opacity-60"
          aria-label="编辑对话标题"
        />
      ) : (
        <div className="group/title flex min-w-0 items-center gap-1.5">
          {runtimeLabel ? (
            <TooltipProvider>
              <Tooltip open={runtimeTooltipOpen} onOpenChange={setRuntimeTooltipOpen}>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className="min-w-0 truncate text-left text-[14px] font-medium text-[hsl(var(--foreground))]"
                    aria-label={`${title}，当前运行环境：${runtimeLabelText}`}
                    aria-expanded={runtimeTooltipOpen}
                    onPointerDown={() => {
                      runtimeTooltipWasOpenRef.current = runtimeTooltipOpen
                    }}
                    onClick={(event) => {
                      // Radix closes tooltips on pointer clicks by default. Keep the
                      // pre-pointer state so a second click can explicitly close it.
                      event.preventDefault()
                      setRuntimeTooltipOpen(
                        event.detail === 0
                          ? (open) => !open
                          : !runtimeTooltipWasOpenRef.current,
                      )
                    }}
                  >
                    {title}
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom" sideOffset={6}>
                  <Monitor size={12} aria-hidden="true" />
                  <span>{runtimeLabel.computerName}</span>
                  <span className="opacity-60">·</span>
                  <Bot size={12} aria-hidden="true" />
                  <span>
                    {runtimeLabel.agentName}
                    {runtimeLabel.status ? `（${runtimeLabel.status}）` : ""}
                  </span>
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          ) : (
            <div className="truncate text-[14px] font-medium text-[hsl(var(--foreground))]">
              {title}
            </div>
          )}
          {activeSessionId && isOwner ? (
            <button
              type="button"
              onClick={beginEditTitle}
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] opacity-0 transition-[opacity,background-color,color] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none group-hover/title:opacity-100"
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
